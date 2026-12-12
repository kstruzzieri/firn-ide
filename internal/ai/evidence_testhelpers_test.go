package ai

// projectConfigOnly is buildSettingsProjection with the evidence a config
// gives on its own (explicit list, catalog, type): what most projection tests
// pin, with no capability store in the picture.
func projectConfigOnly(loaded loadedAgentConfig, loadErr error) SettingsProjection {
	return buildSettingsProjection(loaded, loadErr, configOnlyEvidence(loaded.Config))
}
