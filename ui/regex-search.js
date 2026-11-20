'use strict';
// Only this static function becomes worker code. User patterns travel as data.
function regexSearchWorker() {
  self.onmessage = ({ data }) => {
    self.postMessage({ started: true });
    try {
      const search = new RegExp(data.pattern, data.flags);
      if (data.replacement !== undefined) {
        self.postMessage({ content: data.source.replace(search, () => data.replacement) });
        return;
      }
      const matches = []; let match;
      while (matches.length < 2000 && (match = search.exec(data.source))) {
        matches.push({ from: match.index, to: match.index + match[0].length });
        if (!match[0].length) search.lastIndex += data.source.codePointAt(search.lastIndex) > 0xffff ? 2 : 1;
      }
      self.postMessage({ matches });
    } catch { self.postMessage({ error: 'Invalid regular expression' }); }
  };
}
class RegexSearch {
  worker = null;
  finish = null;

  cancel() { this.finish?.(null, true); }

  run(data) {
    this.cancel();
    return new Promise(resolve => {
      let timer, url;
      const finish = (result, terminate = false) => {
        if (this.finish !== finish) return;
        clearTimeout(timer);
        if (url) URL.revokeObjectURL(url);
        const worker = this.worker;
        if (worker) {
          worker.onmessage = worker.onerror = null;
          if (terminate) {
            worker.terminate();
            this.worker = null;
          }
        }
        this.finish = null;
        resolve(result);
      };
      this.finish = finish;
      try {
        if (!this.worker) {
          // WebKit can load a blob worker after its constructor returns.
          url = URL.createObjectURL(new Blob([`(${regexSearchWorker.toString()})()`], { type: 'text/javascript' }));
          this.worker = new Worker(url);
        }
        const worker = this.worker;
        worker.onmessage = ({ data: result }) => {
          if (result.started) {
            clearTimeout(timer);
            const error = data.literal ? 'Search took too long. Try again.' : 'Search took too long. Simplify the regular expression.';
            timer = setTimeout(() => finish({ error }, true), data.literal ? 5000 : 500);
          } else finish(result);
        };
        worker.onerror = event => { event.preventDefault(); finish({ error: 'Search unavailable. Try again.' }, true); };
        timer = setTimeout(() => finish({ error: 'Search unavailable. Try again.' }, true), 5000);
        worker.postMessage(data);
      } catch { finish({ error: 'Search unavailable. Try again.' }, true); }
    });
  }
}
