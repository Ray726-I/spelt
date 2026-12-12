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

function versionLimit() {
  const value = preferences.get('versionLimit', 0);
  return [5,10,20].includes(value) ? value : 0;
}

async function clearVersions(owner) {
  const choice = await ask(owner ? 'Clear versions for ' + owner.name + '?' : 'Clear all local versions?',
    'This permanently removes saved snapshots. Your files and recovery drafts stay intact.',
    [{label:'Cancel',value:'cancel'}, {label:'Clear versions',value:'clear',style:'destructive'}]);
  if (choice !== 'clear') return;
  await invoke('document_versions', {documentId:owner?.documentId, action:owner ? 'clear' : 'clear-all'});
  toast('Local versions cleared.');
}

async function compareVersion(owner, version) {
  const snapshot = await invoke('document_versions', {documentId:owner.documentId, action:'read', version:version.id});
  if (owner !== focusedDocument()) return;
  const choice = await ask('Compare local version', 'Restore opens an unsaved copy in a new tab. Your current document stays intact.',
    [{label:'Cancel',value:'cancel'}, {label:'Restore as copy',value:'copy',style:'suggested'}],
    null, [['Current document',owner.content],[new Date(version.time).toLocaleString(),snapshot]]);
  if (choice === 'copy') await newDocument(false, snapshot);
}

async function showVersions() {
  const owner = focusedDocument();
  if (!owner?.path) { toast('Save this document before checking versions.'); return; }
  const generation = ++reviewRequest;
  const dialog = beginReview('Local versions', 'Loading versions…');
  try {
    const rows = await invoke('document_versions', {documentId:owner.documentId, action:'list'});
    if (!dialog.open || generation !== reviewRequest) return;
    const note = versionLimit() ? '' : ' Recording is off in Settings → Workspace.';
    $('review-message').textContent = (rows.length ? 'Choose a save to compare with ' + owner.name + '.' : 'No versions at this file path yet.') + note;
    for (const [index,row] of rows.entries()) {
      const detail = index === 0 ? 'Newest snapshot' : index === 1 ? 'Previous snapshot' : index + ' snapshots earlier';
      reviewRow(new Date(row.time).toLocaleString(), detail + ' · ' + row.bytes.toLocaleString() + ' bytes', () => {
        dialog.close();
        compareVersion(owner,row).catch(toast);
      });
    }
    if (rows.length) {
      const clear = document.createElement('button');
      clear.textContent = 'Clear versions for this file…';
      clear.className = 'text-button';
      clear.onclick = () => { dialog.close(); clearVersions(owner).catch(toast); };
      $('review-list').append(clear);
    }
  } catch (error) {
    if (generation === reviewRequest) $('review-message').textContent = String(error);
  }
}
