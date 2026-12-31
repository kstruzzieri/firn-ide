import { useCallback } from 'react';
import { useWorkspaceFiles } from '../../hooks/useWorkspaceFiles';
import { ensureEditorFileOpen } from '../../utils/editorNavigation';
import { matchFiles } from '../../utils/fileMatches';
import { pathUnderRoot } from '../../utils/workspaceRegions';
import { Picker } from './CommandPalette';

export function FilePicker({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { folder, listing, recent, isCurrent, sameSession } = useWorkspaceFiles(open);

  const results = useCallback(
    (query: string) => {
      if (!folder) return { matches: [], status: 'Open a folder to find files.' };
      if (!listing) return { matches: [], status: 'Listing files…' };
      if ('error' in listing)
        return { matches: [], status: `Could not list files. ${listing.error}` };
      if (!listing.paths.length) return { matches: [], status: 'No files in this workspace' };

      const { files, count } = matchFiles(listing.paths, query, recent);
      if (!count) return { matches: [], status: 'No files found' };
      const total = `${count} ${count === 1 ? 'file' : 'files'}`;
      return {
        status: count > files.length ? `Showing ${files.length} of ${total}` : total,
        matches: files.map((title) => ({
          title,
          id: encodeURIComponent(title),
          run: () => {
            if (isCurrent()) {
              void ensureEditorFileOpen(pathUnderRoot(folder, title), {
                shouldApply: sameSession,
              });
            }
          },
        })),
      };
    },
    [folder, listing, recent, isCurrent, sameSession]
  );

  return (
    <Picker
      open={open}
      onClose={onClose}
      label="Go to File"
      listLabel="Workspace files"
      placeholder="Type a file name or path"
      id="go-to-file"
      results={results}
    />
  );
}
