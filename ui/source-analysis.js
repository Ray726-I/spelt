'use strict';
function countWords(text) {
  let words = 0, inWord = false;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    const space = code === 32 || (code >= 9 && code <= 13) || code === 0xa0 || code === 0x1680
      || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029
      || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
    if (space) inWord = false;
    else if (!inWord) { inWord = true; words++; }
  }
  return words;
}

function sourceOutline(text) {
  const headings = [];
  let fence = null, offset = 0, lineNumber = 0, previous = null;
  while (offset < text.length && headings.length < 1000) {
    const next = text.indexOf('\n', offset);
    const end = next < 0 ? text.length : next;
    const line = text.slice(offset, Math.min(end, offset + 400)).replace(/\r$/, '');
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      previous = null;
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
    } else if (!fence) {
      const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/.exec(line);
      const underline = /^ {0,3}(=+|-+)[ \t]*\r?$/.exec(line);
      if (heading) headings.push({ level: heading[1].length, text: heading[2].trim(), offset, lineNumber });
      else if (underline && previous) headings.push({ ...previous, level: underline[1][0] === '=' ? 1 : 2 });
      if (heading || underline || !line.trim() || /^(?: {4}|\t| {0,3}(?:>|[-*+]\s|\d+[.)]\s|<|(?:[-*_]\s*){3,}$))/.test(line)) {
        previous = null;
      } else if (!previous) {
        previous = { text: line.trim(), offset, lineNumber };
      } else if (previous.text.length < 400) {
        previous.text = (previous.text + ' ' + line.trim()).slice(0, 400);
      }
    }
    offset = end + 1;
    lineNumber++;
  }
  return headings;
}

// One running job and one replaceable queued job share the worker. A stale
// response settles its own promise without overwriting the latest revision.
function analysisWorker(create, fallback) {
  let worker = null, running = null, queued = null;
  async function start() {
    if (running || !queued) return;
    const job = running = queued;
    queued = null;
    const finish = result => {
      running = null;
      job.resolve(job.stale ? null : result);
      void start();
    };
    const failed = () => {
      worker?.terminate(); worker = null;
      finish(job.stale ? null : fallback(job.source));
    };
    try {
      worker ??= await create();
      if (job.stale) { finish(null); return; }
      worker.onmessage = event => finish(event.data);
      worker.onerror = event => { event.preventDefault(); failed(); };
      worker.postMessage(job.source);
    } catch { failed(); }
  }
  return {
    run(source) {
      if (queued?.source === source) return queued.promise;
      if (!running?.stale && running?.source === source) return running.promise;
      if (running && !running.stale) { running.stale = true; running.resolve(null); }
      queued?.resolve(null);
      const job = queued = { source };
      job.promise = new Promise(resolve => { job.resolve = resolve; });
      void start();
      return job.promise;
    }
  };
}
function workerFromScript(code) {
  const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  try {
    const worker = new Worker(url);
    const release = () => URL.revokeObjectURL(url);
    worker.addEventListener('message', release, { once: true });
    worker.addEventListener('error', release, { once: true });
    // A superseded first request can terminate before the script loads.
    const terminate = worker.terminate.bind(worker);
    worker.terminate = () => { release(); terminate(); };
    return worker;
  } catch (error) { URL.revokeObjectURL(url); throw error; }
}
function scanWorker(scan) {
  return analysisWorker(() => workerFromScript(`self.onmessage = ({data}) => self.postMessage((${scan})(data));`), scan);
}
const wordCountWorker = scanWorker(countWords);
const limitedOutlineWorker = scanWorker(sourceOutline);
const sourceHeadingWorker = analysisWorker(async () => {
  // Load the bundled factory through the app's asset loader. Blob workers
  // work with both file previews and WebKit's custom app URL scheme.
  await loadAsset('vendor/editor/outline-worker.js');
  return workerFromScript(`(${runOutlineWorker})();`);
}, text => window.FolioEditor?.headings(text) ?? sourceOutline(text));
