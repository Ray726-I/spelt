'use strict';

// Single owner for live document sessions, per-document save serialization,
// and autosave timers. Reloading or closing a document advances its session
// generation so stale timers and queued writes can never touch the new session.
class DocumentSessionRegistry {
  constructor(timers = globalThis) {
    this.timers = timers;
    this.documents = new Map();
    this.pendingSaves = new Map();
    this.autoSaveTimers = new Map();
    this.generations = new Map();
    this.docGenerations = new WeakMap();
  }

  register(doc) {
    if (!doc?.documentId) return;
    const id = doc.documentId;
    const previous = this.documents.get(id);
    if (previous && previous !== doc) {
      this.cancelAutoSave(id);
      previous.superseded = true;
      const nextGeneration = (this.generations.get(id) || 0) + 1;
      this.generations.set(id, nextGeneration);
      this.docGenerations.set(doc, nextGeneration);
    } else if (!this.docGenerations.has(doc)) {
      const generation = this.generations.get(id) || 1;
      this.generations.set(id, generation);
      this.docGenerations.set(doc, generation);
    }
    delete doc.superseded;
    this.documents.set(id, doc);
  }

  remove(docOrId) {
    const id = typeof docOrId === 'string' ? docOrId : docOrId?.documentId;
    if (!id) return;
    this.cancelAutoSave(id);
    const live = this.documents.get(id);
    if (live && typeof live === 'object') live.superseded = true;
    if (docOrId && typeof docOrId === 'object' && docOrId !== live) docOrId.superseded = true;
    this.generations.set(id, (this.generations.get(id) || 0) + 1);
    this.documents.delete(id);
  }

  reorder(orderedDocs) {
    this.documents.clear();
    for (const doc of orderedDocs) {
      if (doc?.documentId) this.documents.set(doc.documentId, doc);
    }
  }

  generationOf(doc) {
    return doc && doc.documentId ? (this.docGenerations.get(doc) ?? null) : null;
  }

  isLive(doc, expectedGeneration = null) {
    if (!doc || !doc.active || doc.closing || doc.transferring || doc.superseded) return false;
    if (!doc.documentId) return true;
    if (this.documents.get(doc.documentId) !== doc) return false;
    if (expectedGeneration !== null) {
      return (
        this.docGenerations.get(doc) === expectedGeneration &&
        this.generations.get(doc.documentId) === expectedGeneration
      );
    }
    return true;
  }

  cancelAutoSave(docOrId) {
    const id = typeof docOrId === 'string' ? docOrId : docOrId?.documentId;
    if (!id) return;
    const timer = this.autoSaveTimers.get(id);
    if (timer !== undefined) {
      this.timers.clearTimeout(timer);
      this.autoSaveTimers.delete(id);
    }
  }

  cancelAllAutoSaves() {
    for (const timer of this.autoSaveTimers.values()) this.timers.clearTimeout(timer);
    this.autoSaveTimers.clear();
  }

  scheduleAutoSave(doc, { delay = 1000, canSchedule, canRun, runSave }) {
    if (!doc?.documentId || !this.isLive(doc)) return;
    const id = doc.documentId;
    this.cancelAutoSave(id);
    if (!canSchedule(doc)) return;
    const generation = this.generationOf(doc);
    const defer = () => this.scheduleAutoSave(doc, { delay, canSchedule, canRun, runSave });
    const timer = this.timers.setTimeout(() => {
      if (this.autoSaveTimers.get(id) === timer) this.autoSaveTimers.delete(id);
      if (!this.isLive(doc, generation)) return;
      const status = canRun(doc);
      if (status === 'defer' || (status === true && this.pendingSaves.has(id))) {
        defer();
        return;
      }
      if (status !== true) return;
      void this.enqueueSave(
        doc,
        () => {
          const status = canRun(doc);
          if (status === 'defer') defer();
          if (status !== true) return false;
          return runSave(doc);
        },
        { expectedGeneration: generation }
      );
    }, delay);
    this.autoSaveTimers.set(id, timer);
  }

  enqueueSave(doc, run, { expectedGeneration = null, onError = null } = {}) {
    if (!this.isLive(doc, expectedGeneration)) return Promise.resolve(false);
    if (!doc.documentId) {
      const direct = Promise.resolve().then(() => {
        if (!this.isLive(doc, expectedGeneration)) return false;
        return run();
      });
      if (onError) direct.catch(onError);
      return direct;
    }
    const id = doc.documentId;
    const generation = expectedGeneration ?? this.generationOf(doc);
    const previous = this.pendingSaves.get(id);
    const operation = (previous || Promise.resolve())
      .catch(() => {})
      .then(() => {
        if (!this.isLive(doc, generation)) return false;
        return run();
      });
    this.pendingSaves.set(id, operation);
    (onError ? operation.catch(onError) : operation.catch(() => {}))
      .finally(() => {
        if (this.pendingSaves.get(id) === operation) this.pendingSaves.delete(id);
      });
    return operation;
  }

  waitForSave(docOrId) {
    const id = typeof docOrId === 'string' ? docOrId : docOrId?.documentId;
    return id ? this.pendingSaves.get(id) : undefined;
  }

  waitForAllSaves(docs = null) {
    const pending = docs
      ? docs.map(doc => this.waitForSave(doc)).filter(Boolean)
      : [...this.pendingSaves.values()];
    return Promise.allSettled(pending);
  }
}

if (typeof module !== 'undefined') module.exports = { DocumentSessionRegistry };
