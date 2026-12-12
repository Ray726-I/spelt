'use strict';

function beginReview(title, message) {
  closeAllMenus();
  const dialog = $('document-review');
  $('review-title').textContent = title;
  $('review-message').textContent = message;
  $('review-list').replaceChildren();
  if (!dialog.open) dialog.showModal();
  return dialog;
}
function reviewRow(title, detail, action) {
  const row = document.createElement('button');
  row.className = 'review-row';
  row.type = 'button';
  const description = document.createElement('span');
  description.textContent = detail;
  row.append(title, description);
  row.onclick = action;
  $('review-list').append(row);
}
let reviewRequest = 0;
async function checkLinks() {
  const owner = focusedDocument();
  if (!owner?.active) return;
  const content = owner.content, generation = ++reviewRequest;
  const dialog = beginReview('Check local links', 'Checking Markdown links and images…');
  try {
    const report = await invoke('check_document_links', {documentId: owner.documentId, content});
    if (generation !== reviewRequest || !dialog.open) return;
    const issues = report.findings.filter(item => !item.uncertain).length;
    $('review-message').textContent = report.checked + ' local links · ' + issues + ' issues · ' +
      (report.findings.length - issues) + ' not checked' + (report.truncated ? ' · Partial report (limit reached)' : '') +
      '. Remote URLs are skipped. Linked documents use their saved contents.';
    const starts = lineStartsFor(content);
    for (const uncertain of [false,true]) {
      const items = report.findings.filter(item => item.uncertain === uncertain);
      if (!items.length) continue;
      const heading = document.createElement('h3');
      heading.textContent = uncertain ? 'Not checked' : 'Needs attention';
      $('review-list').append(heading);
      for (const item of items) {
        reviewRow('Line ' + item.line + ' · ' + item.reason, item.target, () => {
          dialog.close();
          enqueue(async () => {
            if (owner !== focusedDocument() || owner.content !== content) { toast('Document changed. Check links again.'); return; }
            if (focusedPane === 'companion') focusPane('main');
            if (owner !== current && !await activateDocument(owner)) return;
            rememberPlace();
            if (documentMode !== 'source') setDocumentMode('source');
            jumpToSource(starts[item.line - 1] || 0);
          });
        });
      }
    }
  } catch (error) {
    if (generation === reviewRequest) $('review-message').textContent = String(error);
  }
}
