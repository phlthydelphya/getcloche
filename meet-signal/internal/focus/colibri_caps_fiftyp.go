package focus

// endpointCapabilities asks JVB for source names and SSRC rewriting, which
// pooled receive slots need (Slice 7 kit step 3,
// docs/superpowers/plans/2026-11-22-slice7-pooled-media-kit.md; shipped since
// Slice 8).
func endpointCapabilities() []string { return []string{"source-names", "ssrc-rewriting"} }
