package focus

import "testing"

// JVB rewrites SSRCs into each receiver's pool (kit step 1 finding 4).
func TestEndpointsAskSSRCRewriting(t *testing.T) {
	if got := endpointCapabilities(); len(got) != 2 || got[0] != "source-names" || got[1] != "ssrc-rewriting" {
		t.Fatalf("endpointCapabilities() = %q, want [source-names ssrc-rewriting]", got)
	}
}
