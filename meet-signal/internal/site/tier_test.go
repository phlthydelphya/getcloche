package site

import "testing"

func TestResolve(t *testing.T) {
	r := NewResolver("latch.app", []Customer{{Slug: "acme", Name: "Acme Co"}})
	cases := []struct {
		host string
		kind HostKind
		name string
		tier Tier
	}{
		{"latch.app", HostApex, "", Consumer},
		{"latch.app:443", HostApex, "", Consumer},
		{"localhost:8080", HostApex, "", Consumer},
		{"acme.latch.app", HostCustomer, "Acme Co", Enterprise},
		{"ACME.latch.app:8443", HostCustomer, "Acme Co", Enterprise},
		{"globex.latch.app", HostInvalid, "", Consumer},
		{"a.acme.latch.app", HostInvalid, "", Consumer},
		{"www.latch.app", HostApex, "", Consumer},
	}
	for _, c := range cases {
		got := r.Resolve(c.host)
		if got.Kind != c.kind || got.Customer.Name != c.name || got.Tier() != c.tier {
			t.Errorf("Resolve(%q) = %+v (tier %v), want kind %v name %q tier %v", c.host, got, got.Tier(), c.kind, c.name, c.tier)
		}
	}
}

func TestParseCustomers(t *testing.T) {
	if got, err := ParseCustomers("  "); err != nil || got != nil {
		t.Fatalf("empty: %v %v", got, err)
	}
	got, err := ParseCustomers(`[{"slug":"acme","name":"Acme Co"}]`)
	if err != nil || len(got) != 1 || got[0].Slug != "acme" {
		t.Fatalf("valid: %v %v", got, err)
	}
	for _, bad := range []string{`not json`, `[{"slug":"Bad Slug","name":"x"}]`, `[{"slug":"ok","name":""}]`} {
		if _, err := ParseCustomers(bad); err == nil {
			t.Errorf("expected error for %q", bad)
		}
	}
}
