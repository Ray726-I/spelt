'use strict';
// Canonical buffer snapshots are copied when queued, never read from a later active tab.
class RecoveryWriter {
  constructor(invoke, warning, timers = globalThis) { this.invoke = invoke; this.warning = warning; this.timers = timers; this.states = new Map(); }
  state(id) {
    if (!this.states.has(id)) this.states.set(id, {
      pending: null, running: null, quiet: null, maximum: null, retired: false, discarded: false, transferred: false,
      error: null, failedRevision: null, retry: null, retryDelay: 1000, persisted: null,
      cleanup: null, cleanupError: null, savedRevision: null,
    });
    return this.states.get(id);
  }
  clear(state) {
    this.timers.clearTimeout(state.quiet);
    this.timers.clearTimeout(state.maximum);
    this.timers.clearTimeout(state.retry);
    state.quiet = state.maximum = state.retry = null;
  }
  report(id, state) {
    if (this.states.get(id) !== state) return;
    const error = state.error || state.cleanupError;
    const retry = state.error ? () => this.flush({ documentId: id })
      : state.cleanupError ? () => this.runCleanup(id, state) : null;
    this.warning(error ? String(error?.message || error) : null, id, retry);
  }
  protection(doc) {
    const state = this.states.get(doc.documentId);
    if (state?.error || state?.cleanupError) return 'unavailable';
    return state?.persisted != null && state.persisted >= doc.revision ? 'recoverable' : 'pending';
  }
  changed(doc, content = doc.content) {
    const id = doc.documentId;
    if (!id) return;
    const state = this.state(id); if (state.retired) return;
    state.pending = { documentId: id, revision: doc.revision, content, name: doc.name };
    this.timers.clearTimeout(state.quiet);
    state.quiet = this.timers.setTimeout(() => {
      state.quiet = null;
      void this.flush(doc);
    }, 1000);
    if (state.maximum === null) state.maximum = this.timers.setTimeout(() => {
      state.maximum = null;
      void this.flush(doc);
    }, 5000);
  }
  async flush(doc) {
    const id = doc.documentId;
    const state = this.states.get(id);
    if (!state || state.retired) return;
    if (!state.running && state.pending) {
      this.clear(state);
      const snapshot = state.pending;
      state.pending = null;
      state.running = Promise.resolve()
        .then(() => this.invoke('recovery_write', { ...snapshot, content: snapshot.content.toString() }))
        .then(() => {
          if (state.retired || (state.savedRevision !== null && snapshot.revision <= state.savedRevision)) return;
          state.error = null;
          state.retryDelay = 1000;
          state.persisted = snapshot.revision;
          this.report(id, state);
          // A clean save can be waiting on this snapshot before it retires the
          // previous journal revision.
          if (state.savedRevision !== null && !state.pending) void this.runCleanup(id, state);
        }, error => {
          if (state.retired || (state.savedRevision !== null && snapshot.revision <= state.savedRevision)) return;
          // Keep the newest snapshot and retry even if editing stops.
          state.pending ??= snapshot;
          state.error = error;
          state.failedRevision = snapshot.revision;
          state.retry = this.timers.setTimeout(() => {
            state.retry = null;
            void this.flush(doc);
          }, state.retryDelay);
          state.retryDelay = Math.min(state.retryDelay * 2, 30000);
          this.report(id, state);
        })
        .finally(() => { state.running = null; });
    }
    await state.running;
    if (!state.error && state.pending && !state.retired) return this.flush(doc);
  }
  async saved(doc, revision) {
    const id = doc.documentId;
    if (!id) return;
    const state = this.state(id);
    if (state.retired) return;
    state.savedRevision = Math.max(state.savedRevision ?? 0, revision);
    if (state.pending && state.pending.revision <= revision) {
      state.pending = null;
      this.clear(state);
    }
    if (state.error && state.failedRevision <= revision) {
      state.error = null;
      state.retryDelay = 1000;
    }
    if (state.cleanupError) state.cleanupError = null;
    if (state.running) await state.running;
    await this.runCleanup(id, state);
    if (state.pending && !state.error) await this.flush(doc);
  }
  runCleanup(id, state) {
    state.cleanup ??= Promise.resolve().then(async () => {
      while (!state.transferred && !state.discarded && (state.retired || state.savedRevision !== null)) {
        const discard = state.retired;
        const revision = state.savedRevision;
        if (!discard) {
          // `recovery_saved` raises the native floor and removes the previous
          // snapshot. Wait for any in-flight or queued newer draft to reach the
          // journal first; a failed write leaves the old snapshot intact and
          // resumes cleanup after its scheduled retry succeeds.
          if (state.running) { await state.running; continue; }
          if (state.pending && state.pending.revision > revision) {
            if (state.error) return false;
            await this.flush({ documentId: id });
            if (state.pending && state.pending.revision > revision) return false;
            continue;
          }
        }
        try {
          if (discard) await this.invoke('recovery_discard', { documentId: id });
          else await this.invoke('recovery_saved', { documentId: id, revision });
        } catch (error) {
          if (state.retired && !discard) continue;
          state.cleanupError = error;
          this.report(id, state);
          return false;
        }
        state.cleanupError = null;
        if (discard || state.savedRevision === revision) state.savedRevision = null;
        if (discard || state.persisted <= revision) state.persisted = null;
        state.discarded = discard;
        this.report(id, state);
      }
      if (!state.retired && !state.pending && !state.running && state.persisted === null &&
        this.states.get(id) === state) this.states.delete(id);
      return true;
    }).finally(() => { state.cleanup = null; });
    return state.cleanup;
  }
  async discard(doc) {
    const id = doc.documentId;
    if (!id) return;
    const state = this.state(id);
    state.retired = true;
    state.pending = state.error = null;
    this.clear(state);
    if (!(await this.runCleanup(id, state))) throw state.cleanupError;
  }
  transferred(doc) {
    const id = doc.documentId;
    const state = this.state(id);
    state.retired = state.transferred = true;
    state.pending = state.error = state.cleanupError = null;
    this.clear(state);
    this.report(id, state);
  }
  restored(doc) {
    this.states.delete(doc.documentId);
    const state = this.state(doc.documentId);
    state.persisted = doc.revision;
    this.report(doc.documentId, state);
  }
}
if (typeof module !== 'undefined') module.exports = { RecoveryWriter };
