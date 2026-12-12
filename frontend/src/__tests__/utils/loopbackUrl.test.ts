import { detectLoopbackUrl, latestFailureReference } from '../../utils/loopbackUrl';
import type { OutputEntry } from '../../types/runOutput';

const line = (text: string, stream: 'stdout' | 'stderr' = 'stdout'): OutputEntry => ({
  stream,
  text,
  timestamp: 1,
});

describe('detectLoopbackUrl', () => {
  it('extracts http://127.0.0.1, localhost, and [::1] endpoints, preferring the newest', () => {
    expect(
      detectLoopbackUrl([
        line('starting on http://localhost:3000'),
        line('listening on http://127.0.0.1:34115/app'),
      ])
    ).toEqual({ url: 'http://127.0.0.1:34115/app', port: '34115' });

    expect(detectLoopbackUrl([line('ready at https://[::1]:8443')])).toEqual({
      url: 'https://[::1]:8443',
      port: '8443',
    });
  });

  it('ignores non-loopback URLs and empty entries', () => {
    expect(detectLoopbackUrl(undefined)).toBeNull();
    expect(detectLoopbackUrl([])).toBeNull();
    expect(detectLoopbackUrl([line('docs at https://example.com:8080/docs')])).toBeNull();
  });
});

describe('latestFailureReference', () => {
  it('prefers the most recent stderr file:line reference over stdout', () => {
    const ref = latestFailureReference([
      line('provider/older_test.go:12: failed', 'stdout'),
      line('provider/admission_test.go:148: want err=context.Canceled', 'stderr'),
    ]);
    expect(ref).toMatchObject({ path: 'provider/admission_test.go', line: 148 });
  });

  it('falls back to stdout when stderr has no file references', () => {
    const ref = latestFailureReference([
      line('    provider/admission_test.go:148: want err=context.Canceled', 'stdout'),
      line('exit status 1', 'stderr'),
    ]);
    expect(ref).toMatchObject({ path: 'provider/admission_test.go', line: 148 });
  });
});
