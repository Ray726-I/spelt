'use strict';
(function (root, factory) {
  const budget = factory();
  if (typeof module === 'object' && module.exports) module.exports = budget;
  else root.FolioDocumentBudget = budget;
})(globalThis, function () {
  const limit = 20 * 1024 * 1024;
  const message = 'This edit would exceed the 20 MiB document limit. The previous document is preserved.';
  const encoder = new TextEncoder();
  function allows(source) {
    if (source.length > limit) return false;
    if (source.length * 3 <= limit || !/[^\x00-\x7f]/.test(source)) return true;
    return encoder.encode(source).length <= limit;
  }
  function allowsReplacement(source, from, to, insert) {
    const length = source.length - (to - from) + insert.length;
    if (length > limit) return false;
    if (length * 3 <= limit) return true;
    return allows(source.slice(0, from) + insert + source.slice(to));
  }
  // A virtual editor supplies the inserted UTF-16 length per batch. Removing
  // or inserting between surrogate halves can add at most four boundary bytes
  // per splice. Recount the complete buffer only when this bound reaches the limit.
  function trackEdits(source) {
    let upper = Math.min(limit, source.length * 3);
    return (next, insertedUnits, splices) => {
      const bound = Math.min(next.length * 3, upper + insertedUnits * 3 + splices * 4);
      if (bound <= limit) { upper = bound; return true; }
      if (next.length > limit) return false;
      const exact = encoder.encode(next.toString()).length;
      if (exact > limit) return false;
      upper = exact;
      return true;
    };
  }
  return { allows, allowsReplacement, trackEdits, limit, message };
});
