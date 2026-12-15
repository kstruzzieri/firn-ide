import { useIDEStore } from '../../stores/ideStore';
import type { workspace } from '../../wails/bindings';

const defs = [
  { id: 'project', name: 'Project', relDir: '', type: 'project', accent: 'project' },
  { id: 'frontend', name: 'Frontend', relDir: 'frontend', type: 'frontend', accent: 'frontend' },
] as workspace.WorkspaceDef[];

describe('workspace identity store slice', () => {
  beforeEach(() => {
    useIDEStore.setState({
      workspaces: [],
      activeWorkspaceId: 'project',
      lastFocusedWorkspaceId: null,
    });
  });

  it('setWorkspaces stores the list', () => {
    useIDEStore.getState().setWorkspaces(defs);
    expect(useIDEStore.getState().workspaces).toHaveLength(2);
  });

  it('setActiveWorkspace accepts a valid id', () => {
    useIDEStore.getState().setWorkspaces(defs);
    useIDEStore.getState().setActiveWorkspace('frontend');
    expect(useIDEStore.getState().activeWorkspaceId).toBe('frontend');
  });

  it('setActiveWorkspace falls back to project for an unknown id', () => {
    useIDEStore.getState().setWorkspaces(defs);
    useIDEStore.getState().setActiveWorkspace('nope');
    expect(useIDEStore.getState().activeWorkspaceId).toBe('project');
  });

  it('setWorkspaces resets active id when it disappears from the new list', () => {
    useIDEStore.getState().setWorkspaces(defs);
    useIDEStore.getState().setActiveWorkspace('frontend');
    useIDEStore.getState().setWorkspaces([defs[0]]); // frontend gone
    expect(useIDEStore.getState().activeWorkspaceId).toBe('project');
  });

  // A root workspace's id carries its type, so one saved before the type changed
  // is not in the list the next time the folder opens.
  describe('with a root id saved under an earlier type', () => {
    const root = {
      id: 'root:frontend',
      name: 'Frontend',
      relDir: '',
      type: 'frontend',
      accent: 'frontend',
    };
    const opened = [defs[0], root, defs[1]] as workspace.WorkspaceDef[];

    it('does not treat a removed child named root:docs as a renamed root', () => {
      const child = { ...defs[1], id: 'root:docs', relDir: 'root:docs' };
      const { setWorkspaces, setActiveWorkspace, setRunProfilesSnapshot } = useIDEStore.getState();
      setWorkspaces([...opened, child] as workspace.WorkspaceDef[]);
      setActiveWorkspace(child.id);
      expect(useIDEStore.getState().activeWorkspaceId).toBe(child.id);

      setRunProfilesSnapshot([], {}, 1, undefined, [], opened);

      expect(useIDEStore.getState().activeWorkspaceId).toBe('project');
      expect(useIDEStore.getState().lastFocusedWorkspaceId).toBeNull();
    });

    it('selects the root when the list arrives after the saved selection', () => {
      useIDEStore.setState({ activeWorkspaceId: 'root:node' });
      useIDEStore.getState().setWorkspaces(opened);
      expect(useIDEStore.getState().activeWorkspaceId).toBe('root:frontend');
      expect(useIDEStore.getState().lastFocusedWorkspaceId).toBe('root:frontend');
    });

    it('selects the root when the saved selection arrives after the list', () => {
      useIDEStore.getState().setWorkspaces(opened);
      useIDEStore.getState().setActiveWorkspace('root:node');
      expect(useIDEStore.getState().activeWorkspaceId).toBe('root:frontend');
    });

    it('falls back to Project when the root is no longer a workspace', () => {
      const named = { ...defs[1], id: 'root:docs', relDir: 'root:docs' };
      useIDEStore.setState({ activeWorkspaceId: 'root:node' });
      useIDEStore.getState().setWorkspaces([...defs, named] as workspace.WorkspaceDef[]);
      expect(useIDEStore.getState().activeWorkspaceId).toBe('project');
      expect(useIDEStore.getState().lastFocusedWorkspaceId).toBeNull();
    });
  });
});
