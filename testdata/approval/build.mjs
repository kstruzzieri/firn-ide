// Run from the repository root. Compile a separate bundle and a local Go
// overlay, leaving both entry points and the shipping dist untouched.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from '../../frontend/node_modules/vite/dist/node/index.js';

const out = resolve('bin/approval');
const script = process.argv.includes('--promotion') ? 'promotion.go' : 'files.go';
mkdirSync(out, { recursive: true });
const change = (source, from, to) => {
  if (!source.includes(from)) throw Error('Review fixture needs updating');
  return source.replace(from, to);
};

const root = process.cwd();
process.chdir('frontend');
await build({
  configFile: resolve('vite.config.ts'),
  build: { outDir: resolve(out, 'ui') },
  plugins: [
    {
      name: 'isolated-review',
      enforce: 'pre',
      transform(code, id) {
        if (id.endsWith('/src/hooks/useGolemBridge.ts')) {
          return `
            import {useEffect} from 'react';
            import {useGolemStore} from '../stores/golemStore';
            import {useIDEStore} from '../stores/ideStore';
            import {EventsOn} from '../wails/runtime';
            export function useGolemBridge(){
              useEffect(()=>{
                const identity = {repoEpoch:1, workspaceId:'ws', conversationId:'chat'};
                useGolemStore.getState().hydrateStatus({
                  identity, workspaceLabel:'Fixture', available:true, needsConsent:false,
                  activeRuns:[{identity:{...identity, runId:'0951f7ce-1602-4dde-a509-b16b8cb7d746'},
                    state:'running',workspaceLabel:'Fixture'}]
                });
                useIDEStore.getState().setGolemPanelCollapsed(false);
                const offEvent=EventsOn('fixture:turn',e=>useGolemStore.getState().ingestEvent(e));
                const offStatus=EventsOn('fixture:status',e=>useGolemStore.getState().ingestRunStatus(e));
                return ()=>{offEvent();offStatus()};
              },[]);
            }`;
        }
        if (id.endsWith('/src/entry.ts')) {
          return `
            import {ApprovalProvider} from './golem/ApprovalProvider';
            import {Call} from '@wailsio/runtime';
            import {EventsOn} from './wails/runtime';
            const invoke = (method, ...args) => Call.ByName('main.ApprovalBridge.'+method, ...args);
            const transport = {
              subscribe: cb => EventsOn('fixture:approval', cb),
              snapshot: () => invoke('Snapshot'),
              checkEvidence: (...a) => invoke('CheckEvidence', ...a),
              lost: () => invoke('Lost'),
              visibility: (...a) => invoke('Visibility', ...a),
              decide: a => invoke('Decide', a),
              revoke: rev => invoke('Revoke', rev),
              claim: (...a) => invoke('Claim',...a),
            };
          ` + change(code, 'createElement(Root)', 'createElement(ApprovalProvider,{transport},createElement(Root))');
        }
      },
    },
  ],
});
process.chdir(root);
let main = readFileSync('main.go', 'utf8');
main = change(main, 'all:frontend/dist', 'all:bin/approval/ui');
// macOS may terminate inside Quit without returning from wapp.Run. Clean
// the temporary workspace on the permitted quit path as well as normal return.
main = change(main, 'app := NewApp()', `app := NewApp()
  bridge, cleanup, fixtureErr := installFixture(app)
  if fixtureErr != nil { log.Fatal("review fixture setup failed") }
  defer cleanup()
  app.quitFn = func() {
    cleanup()
    app.v3app.Quit()
  }`);
main = change(main, 'application.NewService(app),', 'application.NewService(app), application.NewService(bridge),');
writeFileSync(resolve(out, 'main.go.txt'), main);
writeFileSync(resolve(out, 'overlay.json'), JSON.stringify({
  Replace: {
    [resolve('main.go')]: resolve(out, 'main.go.txt'),
    [resolve('approval_fixture.go')]: resolve('testdata/approval/fixture.go'),
    [resolve('approval_script.go')]: resolve('testdata/approval', script),
  },
}));
