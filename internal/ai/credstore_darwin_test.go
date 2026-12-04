//go:build darwin

package ai

import "testing"

// /usr/bin/security cannot suppress Keychain dialogs. A local turn must not
// call it until an explicit settings action has populated the cache.
func TestLocalKeychainReadWaitsForSettings(t *testing.T) {
	svc, _, _, _ := newRealRunnerHarness(t, openAICompatConfigJSON("local", "http://127.0.0.1:11434", ""))
	store := newKeychainCredentialStore("io.github.kstruzzieri.firn.test")
	reads := 0
	store.get = func(string, bool) (string, error) {
		reads++
		return "synthetic-key", nil
	}
	svc.credStore = store
	svc.ensureAgentCredential()
	sn := svc.snapshotOrBuild()
	if _, found := svc.creds.get(sn.agentAccount); found || reads != 0 {
		t.Fatalf("cold local turn checked Keychain: found=%t reads=%d", found, reads)
	}
	proj, err := svc.Settings()
	if err != nil || len(proj.Providers) != 1 || proj.Providers[0].CredentialSource != "store" {
		t.Fatalf("explicit Settings did not read the stored credential: %v", err)
	}
	svc.ensureAgentCredential()
	svc.bindingGate.RLock()
	target, _, err := svc.resolveSendTargetLocked(svc.currentBinding().policy)
	svc.bindingGate.RUnlock()
	if err != nil || target.apiKey != "synthetic-key" || reads != 1 {
		t.Fatalf("warm local turn did not reuse the Settings read: reads=%d, err=%v", reads, err)
	}
}
