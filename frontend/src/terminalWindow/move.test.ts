/** The terminals on their way to their own window and back, page against page (#606). */
import { waitFor } from '@testing-library/react';
import { FakeGo } from '../__tests__/helpers/fakeTerminalGo';
import { linesOf, loadPage, settle, type Page } from '../__tests__/helpers/terminalPages';
import type { useIDEStore } from '../stores/ideStore';
import type { useGitStore } from '../stores/gitStore';
import type * as MainPage from './mainPage';
import type * as SatellitePage from './satellitePage';

jest.unmock('@xterm/xterm');
jest.unmock('@xterm/addon-fit');
jest.unmock('@xterm/addon-serialize');
jest.mock('../wails/bindings', () => {
  const { TERMINAL_CALLS } = jest.requireActual('../__tests__/helpers/terminalPages');
  return {
    ...jest.requireActual('../wails/bindings'),
    ...Object.fromEntries(TERMINAL_CALLS.map((name: string) => [name, jest.fn()])),
  };
});

let go: FakeGo;
let main: Page;
let ide: typeof useIDEStore;
let git: typeof useGitStore;
let mainPage: typeof MainPage;
let satellitePage: typeof SatellitePage;
const pages: Page[] = [];

beforeEach(() => {
  jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  jest.spyOn(document, 'hasFocus').mockReturnValue(true);
  main = loadPage((require) => {
    ide = require('../../stores/ideStore').useIDEStore;
    git = require('../../stores/gitStore').useGitStore;
    mainPage = require('../../terminalWindow/mainPage');
    const { mainTerminalHost } = require('../../terminalWindow/mainHost');
    require('../../components/Terminal/terminalRegistry').setTerminalHost(mainTerminalHost);
  });
  pages.push(main);
  main.registry.ensureGlobalTerminalListener();
  go = new FakeGo(main, () => {
    const page = loadPage((require) => {
      satellitePage = require('../../terminalWindow/satellitePage');
    });
    pages.push(page);
    // The page loads later than the call that opened the window returns.
    setTimeout(() => satellitePage.startSatellitePage(), 5);
    return page;
  });
  mainPage.startMainPage();
});

afterEach(async () => {
  await settle();
  pages.splice(0).forEach((page) => page.dispose());
  document.body.replaceChildren();
  jest.restoreAllMocks();
});

const stateOf = (page: Page) => page.store.getState();
const phaseOf = (page: Page) => stateOf(page).windowState.phase;
const titlesOf = (page: Page) => stateOf(page).terminalSessions.map(({ title }) => title);

async function newTerminal(page = main) {
  page.registry.createSession(page.panel(), () => false);
  await page.registry.newSessionSettled();
  const id = stateOf(page).activeTerminalSessionId!;
  return { id, term: page.show(id, page.panel()) };
}

// Waits until the page has the terminals and their input is its own.
async function arrivedIn(page: () => Page | null, posted: string) {
  await waitFor(() => {
    expect(page()).not.toBeNull();
    expect(phaseOf(page()!)).toBe(page() === main ? 'docked' : 'undocked');
    expect(go.posted.at(-1)).not.toBe(undefined);
    expect(go.posted).toContain(posted);
  });
  await settle();
  return page()!;
}
async function undock() {
  go.posted = [];
  mainPage.undockTerminals();
  return arrivedIn(() => go.satellite, 'terminal: released');
}
async function dock() {
  go.posted = [];
  satellitePage.dockFromWindow();
  return arrivedIn(() => main, 'main: released');
}

it('carries running output to the other window and back, with no number missing or twice', async () => {
  const { id } = await newTerminal();
  let n = 0;
  const counter = setInterval(() => go.print(id, `n${n++}\r\n`), 1);
  await settle();

  const window = await undock();
  const there = window.show(id, window.panel());
  await settle();
  expect(linesOf(there).filter(Boolean).length).toBeGreaterThan(10);
  expect(titlesOf(window)).toEqual(['Terminal 1']);
  expect(titlesOf(main)).toEqual([]);
  there.input('typed there');

  await dock();
  const back = main.show(id, main.panel());
  await settle();
  clearInterval(counter);
  await settle();
  expect(linesOf(back).filter(Boolean)).toEqual(Array.from({ length: n }, (_, i) => `n${i}`));
  back.input(' and here');
  await settle();
  expect(window.typed(id) + main.typed(id)).toBe('typed there and here');
  expect(go.shells.size).toBe(1);
  expect(ide.getState().toast).toBeNull();
});

it('gives the editor the height of the panel it leaves, and opens it again', async () => {
  ide.setState({ isBottomPanelCollapsed: false, activeTerminalTab: 'terminal' });
  await newTerminal();
  const window = await undock();
  expect(ide.getState().isBottomPanelCollapsed).toBe(true);
  expect(stateOf(window).focusWanted).toBe(true);
  expect(stateOf(window).announcement?.text).toBe('Terminal moved to its own window');

  // The Files column, with the bottom panel in it, can be collapsed meanwhile.
  ide.setState({ isFilesPanelCollapsed: true, activeTerminalTab: 'output' });
  await dock();
  expect(ide.getState()).toMatchObject({
    isBottomPanelCollapsed: false,
    isFilesPanelCollapsed: false,
    activeTerminalTab: 'terminal',
  });
  expect(stateOf(main).focusWanted).toBe(true);
  expect(stateOf(main).announcement?.text).toBe('Terminal docked');
});

it('leaves the panel open when it shows something else', async () => {
  ide.setState({ isBottomPanelCollapsed: false, activeTerminalTab: 'output' });
  await newTerminal();
  await undock();
  expect(ide.getState().isBottomPanelCollapsed).toBe(false);
});

it('moves with no terminals open', async () => {
  const window = await undock();
  expect(titlesOf(window)).toEqual([]);
  const { id } = await newTerminal(window);
  go.print(id, 'a new shell there');
  await dock();
  expect(linesOf(main.show(id, main.panel()))[0]).toBe('a new shell there');
});

it('waits for a terminal that is being started, and takes it along', async () => {
  let started!: (id: string) => void;
  main.calls.CreateTerminal.mockReturnValueOnce(new Promise((resolve) => (started = resolve)));
  main.registry.createSession(main.panel(), () => false);
  mainPage.undockTerminals();
  await waitFor(() => expect(phaseOf(main)).toBe('moving'));
  const id = go.create();
  go.print(id, 'prompt % ');
  await settle();
  expect(go.posted).not.toContain('main: list');

  started(id);
  const window = await arrivedIn(() => go.satellite, 'main: rest');
  expect(titlesOf(window)).toEqual(['Terminal 1']);
  expect(linesOf(window.show(id, window.panel()))[0]).toBe('prompt % ');
});

it('keeps the tabs as they are while the terminals are on their way', async () => {
  const { id } = await newTerminal();
  await newTerminal();
  // Held up at the first copy.
  const passOn = main.calls.PostTerminalWindowMessage.getMockImplementation()!;
  let goOn!: () => void;
  const held = new Promise<void>((resolve) => (goOn = resolve));
  main.calls.PostTerminalWindowMessage.mockImplementation(async (message) => {
    if (message.kind === 'copy') await held;
    return passOn(message);
  });
  mainPage.undockTerminals();
  await waitFor(() => expect(go.posted).toContain('main: list'));
  expect(stateOf(main).locked).toBe(true);
  main.registry.createSession(main.panel(), () => false);
  main.registry.closeSession(id);
  stateOf(main).renameTerminalSession(id, 'other');
  stateOf(main).reorderTerminalSessions(0, 1);
  stateOf(main).setActiveTerminalSession(id);
  mainPage.toggleTerminalWindow();
  goOn();
  const window = await arrivedIn(() => go.satellite, 'main: rest');
  expect(titlesOf(window)).toEqual(['Terminal 1', 'Terminal 2']);
  expect(stateOf(window).activeTerminalSessionId).not.toBe(id);
  expect(go.shells.size).toBe(2);
  expect(main.calls.OpenTerminalWindow).toHaveBeenCalledTimes(1);
  expect(stateOf(main).locked).toBe(false);
});

it('stays where it is when output goes missing on the way, and says so', async () => {
  const { id, term } = await newTerminal();
  go.print(id, 'one\r\n');
  await settle();
  // The window's page fails to fetch a chunk while the terminals are copied.
  go.lose = (page, name) => page === go.satellite && name === 'terminal:output' && lost++ === 0;
  let lost = 0;
  const copy = main.calls.PostTerminalWindowMessage.getMockImplementation()!;
  main.calls.PostTerminalWindowMessage.mockImplementation(async (message) => {
    if (message.kind === 'copy') {
      go.print(id, 'two\r\n');
      go.print(id, 'three\r\n');
      await settle();
    }
    return copy(message);
  });
  mainPage.undockTerminals();
  await waitFor(() => expect(ide.getState().toast?.message).toContain('some output of Terminal 1'));
  await settle();
  expect(phaseOf(main)).toBe('docked');
  expect(linesOf(term).filter(Boolean)).toEqual(['one', 'two', 'three']);
  term.input('still here');
  await settle();
  expect(main.typed(id)).toBe('still here');
  expect(stateOf(main).locked).toBe(false);
});

it('fetches a copy again that did not come through, and gives up when it never does', async () => {
  const { id } = await newTerminal();
  go.print(id, 'one\r\n');
  let failures = 2;
  go.failFetch = (kind) => kind === 'copy' && failures-- > 0;
  const window = await undock();
  expect(linesOf(window.show(id, window.panel()))[0]).toBe('one');
  await dock();
  const back = main.show(id, main.panel());

  go.failFetch = (kind) => kind === 'copy';
  mainPage.undockTerminals();
  await waitFor(() => expect(ide.getState().toast?.message).toContain('Load failed'));
  await settle();
  expect(phaseOf(main)).toBe('docked');
  expect(titlesOf(main)).toEqual(['Terminal 1']);
  expect(stateOf(main).locked).toBe(false);
  go.print(id, 'two');
  back.input('still here');
  await settle();
  expect(linesOf(back).slice(0, 2)).toEqual(['one', 'two']);
  expect(main.typed(id)).toBe('still here');
});

describe.each(['undock', 'dock'])('%s input handover', (direction) => {
  afterEach(() => {
    jest.useRealTimers();
  });

  // Hold one write open so the marker is still in the source queue at commit.
  async function moving(marker = '-marker', loseInstalledReply = false) {
    const { id } = await newTerminal();
    const source = direction === 'undock' ? main : await undock();
    const original = source.show(id, source.panel());
    jest.useFakeTimers();
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const record = source.calls.WriteTerminal.getMockImplementation()!;
    source.calls.WriteTerminal.mockImplementationOnce(async (...args) => {
      await record(...args);
      await held;
    });
    original.input('prefix');
    if (marker) original.input(marker);
    go.posted = [];
    mainPage.toggleTerminalWindow();
    const target = source === main ? go.satellite! : main;
    if (loseInstalledReply) {
      const post = target.calls.PostTerminalWindowMessage.getMockImplementation()!;
      target.calls.PostTerminalWindowMessage.mockImplementation(async (message) => {
        await post(message);
        if (message.kind === 'installed') await new Promise(() => {});
      });
    }
    await jest.advanceTimersByTimeAsync(100);
    expect(stateOf(target).activeTerminalSessionId).toBe(id);
    const moved = target.show(id, target.panel());
    moved.input('\r');
    const notice = () => (target === main ? ide.getState().toast?.message : stateOf(target).notice);
    const typed = () => source.typed(id) + target.typed(id);
    expect(typed()).toBe('prefix');
    return { id, source, target, moved, finish, notice, typed };
  }

  it('takes confirmed input even if the reply to installed never comes', async () => {
    const { finish, notice, typed } = await moving('-marker', true);
    finish();
    await jest.advanceTimersByTimeAsync(7000);
    expect(typed()).toBe('prefix-marker\r');
    expect(notice()).toBeFalsy();
  });

  it.each(['', '-marker'])(
    'retries a failed post and transfers %j exactly once',
    async (marker) => {
      const { source, target, finish, notice, typed } = await moving(marker);
      const send = source.calls.PostTerminalWindowMessage;
      const deliver = send.getMockImplementation()!;
      send.mockRejectedValueOnce(new Error('post failed'));
      // The response to the retry is lost after Go accepted the input.
      send.mockImplementationOnce(async (message) => {
        await deliver(message);
        throw new Error('reply lost');
      });
      let failures = 2;
      go.failFetch = (kind) => kind === 'rest' && failures-- > 0;
      finish();
      await jest.advanceTimersByTimeAsync(7000);
      expect(typed()).toBe(`prefix${marker}\r`);
      expect(notice()).toBeFalsy();
      expect(go.posted.filter((message) => message.endsWith(': released'))).toHaveLength(1);
      expect(target.calls.ResizeTerminal).toHaveBeenCalled();
    }
  );

  it('distinguishes a timed out sender from a confirmed empty queue', async () => {
    const { source, finish, notice, typed, moved } = await moving();
    source.calls.PostTerminalWindowMessage.mockRejectedValue(new Error('post failed'));
    finish();
    await jest.advanceTimersByTimeAsync(3000);
    go.giveUpOnRest();
    await jest.advanceTimersByTimeAsync(1);
    expect(notice()).toContain('Check or clear the line');
    expect(typed()).toBe('prefix');
    moved.input('fresh');
    await jest.advanceTimersByTimeAsync(1);
    expect(typed()).toBe('prefixfresh');
  });

  it('does not carry a queued Enter or a late reply into a return move', async () => {
    const { id, source, target, finish, notice } = await moving();
    const receive = target.receive;
    let late!: () => void;
    target.receive = (event, message) => {
      if (event === 'terminal:window-message' && 'kind' in message && message.kind === 'rest') {
        late = () => receive(event, message);
      } else receive(event, message);
    };
    finish();
    await jest.advanceTimersByTimeAsync(3100);
    // Go has stopped waiting for the acknowledgement. Its next move can
    // overtake the page's own handover timeout.
    go.giveUpOnRelease();
    mainPage.toggleTerminalWindow();
    await jest.advanceTimersByTimeAsync(100);
    late();
    await jest.advanceTimersByTimeAsync(7000);
    const owner = target === main ? go.satellite! : main;
    expect(source.typed(id)).toBe('prefix');
    expect(target.typed(id)).toBe('');
    expect(stateOf(owner).activeTerminalSessionId).toBe(id);
    expect(notice()).toContain('Check or clear the line');
    owner.show(id, owner.panel()).input('fresh');
    await jest.advanceTimersByTimeAsync(1);
    expect(owner.typed(id)).toBe(owner === source ? 'prefixfresh' : 'fresh');
  });

  it.each(['failed fetch', 'lost message', 'late fetch'])(
    'never sends a queued Enter after a %s',
    async (failure) => {
      const { target, moved, finish, notice, typed } = await moving();
      let deliver: (() => void) | undefined;
      if (failure === 'failed fetch') go.failFetch = (kind) => kind === 'rest';
      if (failure === 'lost message') {
        const receive = target.receive;
        target.receive = (event, message) => {
          if (event === 'terminal:window-message') deliver = () => receive(event, message);
          else receive(event, message);
        };
      }
      if (failure === 'late fetch') {
        const fetch = target.calls.FetchTerminalWindowPayload.getMockImplementation()!;
        target.calls.FetchTerminalWindowPayload.mockImplementationOnce(async (number) => {
          const payload = await fetch(number);
          await new Promise<void>((resolve) => (deliver = resolve));
          return payload;
        });
      }
      finish();
      await jest.advanceTimersByTimeAsync(7000);
      expect(typed()).toBe('prefix');
      expect(notice()).toContain('Input typed during the move');
      moved.input('fresh');
      deliver?.();
      await jest.advanceTimersByTimeAsync(1);
      expect(typed()).toBe('prefixfresh');
      expect(target.calls.ResizeTerminal).toHaveBeenCalled();
      expect(go.posted.filter((message) => message.endsWith(': released'))).toHaveLength(1);
    }
  );
});

it('takes input again when what was still waiting to be sent does not come through', async () => {
  const { id } = await newTerminal();
  go.failFetch = (kind) => kind === 'rest';
  const window = await undock();
  const term = window.show(id, window.panel());
  await waitFor(() => expect(stateOf(window).notice).toContain('Input typed during the move'));
  term.input('typed there');
  await settle();
  expect(window.typed(id)).toBe('typed there');
  expect(window.calls.ResizeTerminal).toHaveBeenCalled();
});

it('says how much history it kept, when that was not all', async () => {
  await newTerminal();
  const passOn = main.calls.PostTerminalWindowMessage.getMockImplementation()!;
  main.calls.PostTerminalWindowMessage.mockImplementation(async (message) => {
    if (message.kind === 'copy') message.payload.copy.kept = 250;
    return passOn(message);
  });
  const window = await undock();
  expect(stateOf(window).notice).toBe(
    'Terminal 1 was too large to move whole. It kept its last 250 lines of history.'
  );
});

it('stops saying that it is busy when a move gets nowhere', async () => {
  jest.useFakeTimers();
  try {
    // A page that never gets the list of what is coming.
    const stuck = loadPage((require) => {
      satellitePage = require('../../terminalWindow/satellitePage');
    });
    pages.push(stuck);
    const moving = { ...go.state, phase: 'moving', move: 1, revision: 5 };
    stuck.calls.AttachTerminalWindow.mockResolvedValue({ state: moving, workspace: null });
    satellitePage.startSatellitePage();
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    const beats = stuck.calls.PostTerminalWindowMessage.mock.calls.filter(
      ([{ kind }]) => kind === 'alive'
    );
    expect(beats.length).toBeGreaterThan(10);
    expect(beats.length).toBeLessThan(40); // then Go's deadline runs out
  } finally {
    jest.useRealTimers();
  }
});

it('goes on in its own window when docking is called off', async () => {
  const { id } = await newTerminal();
  const window = await undock();
  const term = window.show(id, window.panel());
  main.calls.PostTerminalWindowMessage.mockImplementation(() => new Promise(() => {}));
  satellitePage.dockFromWindow();
  await waitFor(() => expect(phaseOf(window)).toBe('docking'));
  go.print(id, 'meanwhile');
  await settle();
  go.callOff('The terminal window did not answer.', true);
  await settle();
  expect(linesOf(term)[0]).toBe('meanwhile');
  expect(titlesOf(main)).toEqual([]);
  expect(stateOf(window).notice).toBe('The terminal window did not answer.');
  expect(stateOf(main).windowState.stuck).toBe(true);
  // The offer to dock without the window is in the panel, which was collapsed.
  expect(ide.getState()).toMatchObject({
    isBottomPanelCollapsed: false,
    activeTerminalTab: 'terminal',
  });
});

it('brings the shells back under their names when the window is lost', async () => {
  const { id } = await newTerminal();
  const window = await undock();
  stateOf(window).renameTerminalSession(id, 'server');
  const second = await newTerminal(window);
  go.exit(second.id, 3);
  await settle();
  go.lost();
  go.print(id, 'still running');
  await waitFor(() => expect(titlesOf(main)).toEqual(['server', 'Terminal 1']));
  const term = main.show(id, main.panel());
  await settle();
  expect(linesOf(term).slice(0, 2)).toEqual([
    '[Earlier output was lost with the terminal window]',
    'still running',
  ]);
  expect(stateOf(main).terminalSessions[1].ended?.exitCode).toBe(3);
  expect(ide.getState().activeTerminalTab).toBe('terminal');
  expect(ide.getState().toast?.message).toContain('The terminal window was lost');
});

it.each(['during', 'after'] as const)(
  'ignores a write from the old move that finishes %s crash recovery',
  async (when) => {
    const { id, term } = await newTerminal();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => (finish = resolve));
    main.calls.WriteTerminal.mockReturnValueOnce(pending);
    term.input('blocked write');
    mainPage.undockTerminals();
    await waitFor(() => expect(phaseOf(main)).toBe('undocked'));
    expect(go.posted).not.toContain('main: rest');

    const list = main.calls.ListTerminals.getMockImplementation()!;
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    main.calls.ListTerminals.mockImplementationOnce(async () => {
      await held;
      return list();
    });
    go.lost();
    await waitFor(() => expect(main.calls.ListTerminals).toHaveBeenCalled());
    if (when === 'during') {
      finish();
      await settle();
      expect(stateOf(main).locked).toBe(true);
    }
    answer();
    await waitFor(() => expect(stateOf(main).locked).toBe(false));
    if (when === 'after') {
      finish();
      await settle();
    }

    expect(stateOf(main).activeTerminalSessionId).toBe(id);
    expect(go.posted).not.toContain('main: rest');
    main.show(id, main.panel()).input('after recovery');
    await settle();
    expect(main.typed(id)).toBe('after recovery');
  }
);

it('can use its tabs after a dock that overtook the end of the last move', async () => {
  const { id, term } = await newTerminal();
  main.calls.WriteTerminal.mockReturnValueOnce(new Promise(() => {}));
  term.input('blocked write');
  mainPage.undockTerminals();
  await waitFor(() => expect(phaseOf(main)).toBe('undocked'));
  // Go does not wait for the main window's input any longer, and the user docks.
  go.giveUpOnRest();
  await waitFor(() => expect(go.posted).toContain('terminal: released'));
  satellitePage.dockFromWindow();
  await waitFor(() => expect(phaseOf(main)).toBe('docked'));
  await new Promise((resolve) => setTimeout(resolve, 1100)); // what stop() waits
  expect(stateOf(main)).toMatchObject({ activeTerminalSessionId: id, locked: false });
});

it('says so when input fails on its way to a terminal that has just moved', async () => {
  const { term } = await newTerminal();
  let fail!: (reason: Error) => void;
  const pending = new Promise<void>((_, reject) => (fail = reject));
  main.calls.WriteTerminal.mockReturnValueOnce(pending);
  term.input('blocked write');
  mainPage.undockTerminals();
  await waitFor(() => expect(phaseOf(main)).toBe('undocked'));
  fail(new Error('input/output error'));
  await waitFor(() =>
    expect(ide.getState().toast?.message).toBe(
      'Terminal 1 did not receive your input: input/output error'
    )
  );
});

it('keeps asking for the shells of a lost window until it gets them', async () => {
  const { id } = await newTerminal();
  await undock();
  let failures = 2;
  const list = main.calls.ListTerminals.getMockImplementation()!;
  main.calls.ListTerminals.mockImplementation(async () => {
    if (failures-- > 0) throw new Error('Load failed');
    return list();
  });
  go.lost();
  await waitFor(() => expect(ide.getState().toast?.message).toContain('Load failed'));
  // A new terminal now would be lost when the others come back.
  main.registry.createSession(main.panel(), () => false);
  expect(main.calls.CreateTerminal).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(titlesOf(main)).toEqual(['Terminal 1']), { timeout: 5000 });
  expect(stateOf(main)).toMatchObject({ locked: false, focusWanted: false });
  expect(id).toBe('term-1');
}, 10_000);

it('keeps new terminals out until the lost ones are back, also when a move is called off', async () => {
  await newTerminal();
  await undock();
  const list = main.calls.ListTerminals.getMockImplementation()!;
  let answer!: () => void;
  const held = new Promise<void>((resolve) => (answer = resolve));
  main.calls.ListTerminals.mockImplementation(async () => {
    await held;
    return list();
  });
  go.lost();
  await waitFor(() => expect(main.calls.ListTerminals).toHaveBeenCalled());
  mainPage.undockTerminals();
  await waitFor(() => expect(phaseOf(main)).toBe('moving'));
  go.callOff('called off');
  await waitFor(() => expect(phaseOf(main)).toBe('docked'));
  expect(stateOf(main).locked).toBe(true);
  go.print('term-1', 'meanwhile');
  answer();
  await waitFor(() => expect(titlesOf(main)).toEqual(['Terminal 1']));
  expect(stateOf(main).locked).toBe(false);
  await settle();
  expect(linesOf(main.show('term-1', main.panel()))).toContain('meanwhile');
});

it('leaves focus in the editor if that is where the user went meanwhile', async () => {
  await newTerminal();
  await undock();
  const editor = document.body.appendChild(document.createElement('textarea'));
  mainPage.dockTerminalsAnyway();
  editor.focus();
  await waitFor(() => expect(titlesOf(main)).toEqual(['Terminal 1']));
  expect(stateOf(main).focusWanted).toBe(false);
});

it('gives focus to the terminal when the user docks it without its window', async () => {
  await newTerminal();
  await undock();
  mainPage.dockTerminalsAnyway();
  await waitFor(() => expect(titlesOf(main)).toEqual(['Terminal 1']));
  expect(stateOf(main).focusWanted).toBe(true);
});

it('moves a quiet shell it brought back without inventing a gap', async () => {
  const { id } = await newTerminal();
  await undock();
  for (const line of ['a', 'b', 'c']) go.print(id, `${line}\r\n`);
  await settle();
  go.lost();
  await waitFor(() => expect(titlesOf(main)).toEqual(['Terminal 1']));
  await settle();
  const window = await undock();
  go.print(id, 'and then this');
  await settle();
  const lines = linesOf(window.show(id, window.panel())).filter(Boolean);
  expect(lines).toEqual(['[Earlier output was lost with the terminal window]', 'and then this']);
});

it('takes along the shells it is still bringing back when the terminals move again', async () => {
  const { id } = await newTerminal();
  await undock();
  // Go's list waits for a shell that was being started in the lost window.
  const list = main.calls.ListTerminals.getMockImplementation()!;
  let answer!: () => void;
  const held = new Promise<void>((resolve) => (answer = resolve));
  main.calls.ListTerminals.mockImplementation(async () => {
    await held;
    return list();
  });
  go.lost();
  await waitFor(() => expect(main.calls.ListTerminals).toHaveBeenCalled());
  mainPage.undockTerminals();
  await waitFor(() => expect(phaseOf(main)).toBe('moving'));
  go.posted = [];
  answer();
  const window = await arrivedIn(() => go.satellite, 'main: rest');
  expect(titlesOf(window)).toEqual(['Terminal 1']);
  go.print(id, 'still running');
  await settle();
  expect(linesOf(window.show(id, window.panel()))).toContain('still running');
});

it('refreshes Git in the main window for a command that ends in the other', async () => {
  const scheduleRefresh = jest.fn();
  git.setState({ scheduleRefresh });
  const { id } = await newTerminal();
  go.print(id, '\x1b]133;A\x07% make\x1b]133;C\x07\r\n');
  const window = await undock();
  expect(scheduleRefresh).not.toHaveBeenCalled();
  go.print(id, '\x1b]133;D;0\x07');
  await settle();
  expect(scheduleRefresh).toHaveBeenCalledTimes(1);

  // Leaving the terminals matters only during a merge (mainHost.ts).
  window.registry.leaveTerminals();
  await settle();
  expect(scheduleRefresh).toHaveBeenCalledTimes(1);
  git.setState({ mergeSession: {} as never });
  window.registry.leaveTerminals();
  await settle();
  expect(scheduleRefresh).toHaveBeenCalledTimes(2);
});

it('starts new shells in the folder the main window has open now', async () => {
  ide.setState({ workspace: { path: '/one', name: 'one' } as never });
  const window = await undock();
  await newTerminal(window);
  ide.setState({ workspace: { path: '/two', name: 'two' } as never });
  await settle();
  await newTerminal(window);
  expect(window.calls.CreateTerminal.mock.calls.map(([dir]) => dir)).toEqual(['/one', '/two']);
});

it('opens the window again after a relaunch, without taking focus or speaking', async () => {
  // Another launch: a main page that starts with the saved preference.
  pages.splice(0).forEach((page) => page.dispose());
  main = loadPage((require) => {
    ide = require('../../stores/ideStore').useIDEStore;
    mainPage = require('../../terminalWindow/mainPage');
  });
  pages.push(main);
  go = new FakeGo(main, () => {
    const page = loadPage((require) => {
      satellitePage = require('../../terminalWindow/satellitePage');
    });
    pages.push(page);
    setTimeout(() => satellitePage.startSatellitePage(), 5);
    return page;
  });
  go.state.restorePending = true;
  ide.setState({ isBottomPanelCollapsed: false, activeTerminalTab: 'terminal' });
  mainPage.startMainPage();
  const window = await arrivedIn(() => go.satellite, 'main: rest');
  expect(titlesOf(window)).toEqual([]);
  expect(stateOf(window)).toMatchObject({ focusWanted: false, announcement: null });
  expect(ide.getState().isBottomPanelCollapsed).toBe(false);
  expect(main.calls.OpenTerminalWindow).toHaveBeenCalledTimes(1);
});

it('keeps to the newest state when an older one comes late', async () => {
  const { id } = await newTerminal();
  const window = await undock();
  main.receive('terminal:window-state', { ...go.state, phase: 'docked', revision: 2 });
  expect(phaseOf(main)).toBe('undocked');
  expect(titlesOf(window)).toEqual(['Terminal 1']);
  expect(id).toBe('term-1');
});

it('waits for its window to have focus before it speaks, and places focus again then', async () => {
  jest.mocked(document.hasFocus).mockReturnValue(false);
  const window_ = await undock();
  expect(stateOf(window_).announcement).toBeNull();
  // WebKit puts focus on the first control of a window that comes up, which
  // undoes what was focused before. It sends this event for it, with the window
  // still hidden.
  expect(stateOf(window_).focusWanted).toBe(true);
  window_.store.setState({ focusWanted: false });
  window.dispatchEvent(new Event('focus'));
  expect(stateOf(window_)).toMatchObject({ focusWanted: true, announcement: null });

  jest.mocked(document.hasFocus).mockReturnValue(true);
  window.dispatchEvent(new Event('focus'));
  window.dispatchEvent(new Event('focus'));
  expect(stateOf(window_).announcement).toEqual({
    id: 1,
    text: 'Terminal moved to its own window',
  });

  // A desktop can refuse to give a window focus. It is said all the same.
  jest.mocked(document.hasFocus).mockReturnValue(false);
  await dock();
  expect(stateOf(main).announcement).toBeNull();
  await waitFor(() => expect(stateOf(main).announcement?.text).toBe('Terminal docked'), {
    timeout: 2000,
  });

  // Unless the terminals have moved on by then.
  await undock();
  main.store.setState({ announcement: null });
  await dock();
  await undock();
  main.store.setState({ focusWanted: false });
  window.dispatchEvent(new Event('focus'));
  await new Promise((resolve) => setTimeout(resolve, 1100));
  expect(stateOf(main)).toMatchObject({ announcement: null, focusWanted: false });
});
