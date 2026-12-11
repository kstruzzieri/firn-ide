package ai

import (
	"testing"
	"time"

	"firn/internal/loginenv/loginenvtest"
)

// TestLoadDefaultAgentConfigWaitsForTheLoginEnvironment: Golem reads its
// config path, and the ${NAME} references its keys may hold, from the user's
// login environment, even when its settings first load while Firn is still
// resolving it (#562). Its snapshot is kept until a reload, so reading too
// early would stick.
func TestLoadDefaultAgentConfigWaitsForTheLoginEnvironment(t *testing.T) {
	sandboxAgentConfigEnv(t)
	t.Chdir(t.TempDir())
	envPath := writeMinimalAgentConfig(t, t.TempDir(), "models.json", "login-model")
	loginenvtest.Start(t, 500*time.Millisecond, "GO_LLM_CONFIG="+envPath)

	loaded, err := loadDefaultAgentConfig()
	if err != nil {
		t.Fatalf("loadDefaultAgentConfig: %v", err)
	}
	if got := loaded.Config.Models["chat"].Name; got != "login-model" {
		t.Errorf("loaded model %q, want the config the login environment names", got)
	}
}
