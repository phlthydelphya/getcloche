package site

import (
	"encoding/json"
	"fmt"
	"net"
	"regexp"
	"strings"
)

type Tier string

const (
	Consumer   Tier = "consumer"
	Enterprise Tier = "enterprise"
)

type Customer struct {
	Slug string `json:"slug"`
	Name string `json:"name"`
}

type HostKind int

const (
	HostApex HostKind = iota
	HostCustomer
	HostInvalid
)

type Resolution struct {
	Kind     HostKind
	Customer Customer
}

// Tier is the tier the server authorizes for the resolved host.
func (r Resolution) Tier() Tier {
	if r.Kind == HostCustomer {
		return Enterprise
	}
	return Consumer
}

type Resolver struct {
	suffix    string
	customers map[string]Customer
}

var slugPattern = regexp.MustCompile(`^[a-z0-9-]{1,63}$`)

// ParseCustomers reads the active-customer allowlist (JSON array). Removing an
// entry expires that customer.
func ParseCustomers(raw string) ([]Customer, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, nil
	}
	var out []Customer
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return nil, fmt.Errorf("customers: %w", err)
	}
	for _, c := range out {
		if !slugPattern.MatchString(c.Slug) || c.Name == "" {
			return nil, fmt.Errorf("customers: invalid entry %q", c.Slug)
		}
	}
	return out, nil
}

func NewResolver(baseDomain string, customers []Customer) *Resolver {
	m := make(map[string]Customer, len(customers))
	for _, c := range customers {
		m[c.Slug] = c
	}
	return &Resolver{suffix: "." + strings.ToLower(baseDomain), customers: m}
}

// Resolve classifies a Host header. Hosts outside the base domain (localhost,
// IPs) count as apex so development works; unknown customer subdomains are invalid.
func (r *Resolver) Resolve(host string) Resolution {
	host = strings.ToLower(host)
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	if !strings.HasSuffix(host, r.suffix) || host == "www"+r.suffix {
		return Resolution{Kind: HostApex} // www is an alias of the apex, never a customer
	}
	if c, ok := r.customers[strings.TrimSuffix(host, r.suffix)]; ok {
		return Resolution{Kind: HostCustomer, Customer: c}
	}
	return Resolution{Kind: HostInvalid}
}
