// Imported only by the disposable Vite build made by measure.py.
import { Window } from '@wailsio/runtime';
import { useIDEStore } from './stores/ideStore';
import { openWorkspaceByPath } from './utils/workspace';
import { WriteFile } from './wails/bindings';

const samples = [];
let sample, root, start, editor, timer;
const elapsed = () => performance.now() - start;

function ready() {
  const state = useIDEStore.getState();
  return (
    state.activeFileId === root + '/LICENSE' &&
    editor?.isConnected &&
    editor.isContentEditable &&
    editor.getBoundingClientRect().height > 0
  );
}

function open() {
  sample = { reads: [] };
  samples.push(sample);
  if (samples.length === 2) sample.alreadyEditable = ready();
  start = performance.now();
  sample.openEpoch = performance.timeOrigin + start;
  void openWorkspaceByPath(root);
}

// Collect late replies too. Never await the tree from the restore or vice versa.
function settled() {
  clearTimeout(timer);
  if (sample.tree == null || sample.reads.some((r) => r.end == null)) return;
  if (samples.length === 1 && (sample.restore == null || sample.editor == null)) return;
  timer = setTimeout(async () => {
    const state = useIDEStore.getState();
    sample.clean = !state.treeError && !state.loadingPaths.size && !state.dirtyPaths.size;
    sample.expanded = state.expandedPaths.size;
    sample.editable = ready();
    if (samples.length === 1) return open();
    await WriteFile(import.meta.env.VITE_RESULT, JSON.stringify(samples), 'utf-8', 'lf', false);
    await Window.Close();
  }, 400);
}

globalThis.study = {
  read(caller, path, issue) {
    clearTimeout(timer);
    const row = { caller, path: path.slice(root.length + 1), start: elapsed() };
    sample.reads.push(row);
    const promise = issue();
    promise.then(
      (entries) => {
        row.end = elapsed();
        row.entries = entries.length;
        settled();
      },
      () => {
        row.end = elapsed();
        row.failed = true;
        settled();
      }
    );
    return promise;
  },
  mark(name) {
    sample[name] = elapsed();
    if (name === 'restore' || name === 'editor') {
      sample[name + 'Issued'] = sample.reads.length;
      sample[name + 'Answered'] = sample.reads.filter((r) => r.end != null).length;
    }
    settled();
  },
  mounted(view) {
    const check = () => {
      if (sample.editor != null) return;
      editor = view.contentDOM;
      if (view.state.doc.length && ready()) this.mark('editor');
      else if (view.contentDOM.isConnected) requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  },
};

// Use the first real Recent Projects response, without adding a second state load.
const unsubscribe = useIDEStore.subscribe((state) => {
  const path = state.recentWorkspaces[0]?.path;
  if (path && path.startsWith(import.meta.env.VITE_FIXTURES + '/')) {
    unsubscribe();
    root = path;
    open();
  }
});
