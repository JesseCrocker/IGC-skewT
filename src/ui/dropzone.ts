// Window-wide drag & drop plus the hidden file input. Hands back plain
// {name, text} pairs; parsing happens in main.

import { decodeIgcBytes, isIgcFileName } from './files';

export interface IncomingFile {
  name: string;
  text: string;
}

export interface IncomingBatch {
  files: IncomingFile[];
  /** Names of dropped files that are not .igc. */
  rejected: string[];
  /** Files that could not be read. */
  failed: Array<{ name: string; error: string }>;
}

export async function readFiles(list: Iterable<File>): Promise<IncomingBatch> {
  const batch: IncomingBatch = { files: [], rejected: [], failed: [] };
  for (const file of list) {
    if (!isIgcFileName(file.name)) {
      batch.rejected.push(file.name);
      continue;
    }
    try {
      batch.files.push({ name: file.name, text: decodeIgcBytes(await file.arrayBuffer()) });
    } catch (err) {
      batch.failed.push({ name: file.name, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return batch;
}

function hasFiles(ev: DragEvent): boolean {
  return ev.dataTransfer?.types.includes('Files') ?? false;
}

/**
 * Accept files dropped anywhere on the window, highlighting `overlay` while a
 * drag is over the page. Returns an uninstall function.
 */
export function installDropzone(overlay: HTMLElement, onFiles: (files: File[]) => void): () => void {
  let depth = 0;
  const show = (on: boolean): void => {
    overlay.hidden = !on;
    document.documentElement.classList.toggle('is-dragging', on);
  };
  const onEnter = (ev: DragEvent): void => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    depth += 1;
    show(true);
  };
  const onOver = (ev: DragEvent): void => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
  };
  const onLeave = (ev: DragEvent): void => {
    if (!hasFiles(ev)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) show(false);
  };
  const onDrop = (ev: DragEvent): void => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    depth = 0;
    show(false);
    const files = Array.from(ev.dataTransfer?.files ?? []);
    if (files.length > 0) onFiles(files);
  };
  window.addEventListener('dragenter', onEnter);
  window.addEventListener('dragover', onOver);
  window.addEventListener('dragleave', onLeave);
  window.addEventListener('drop', onDrop);
  return () => {
    window.removeEventListener('dragenter', onEnter);
    window.removeEventListener('dragover', onOver);
    window.removeEventListener('dragleave', onLeave);
    window.removeEventListener('drop', onDrop);
  };
}
