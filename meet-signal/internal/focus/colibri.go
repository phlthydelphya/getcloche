package focus

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

const colibriBase = "/colibri/v2/conferences"

type Client struct {
	baseURL     string
	hc          *http.Client
	mu          sync.Mutex
	conferences map[string]bool
}

func NewClient(baseURL string) *Client {
	return &Client{
		baseURL:     strings.TrimRight(baseURL, "/"),
		hc:          &http.Client{Timeout: 10 * time.Second},
		conferences: make(map[string]bool),
	}
}

// CreateEndpoint creates (or reuses) the conference and adds one endpoint.
// Returns JVB's ICE/DTLS transport and the conference-level sources.
func (c *Client) CreateEndpoint(ctx context.Context, meetingID, endpointID string) (*IceUdpTransport, []MediaSource, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	create := !c.conferences[meetingID]
	body := ConferenceModify{
		MeetingID: meetingID,
		Name:      meetingID + "@latch.local",
		Create:    create,
		Endpoints: []Endpoint{{
			ID:           endpointID,
			Create:       true,
			Medias:       defaultMedias(),
			Transport:    &EndpointTransport{IceControlling: true},
			Capabilities: endpointCapabilities(),
		}},
	}
	var resp ConferenceModified
	method, url := http.MethodPost, c.baseURL+colibriBase
	if !create {
		method, url = http.MethodPatch, url+"/"+meetingID
	}
	if err := c.do(ctx, method, url, body, &resp); err != nil {
		return nil, nil, fmt.Errorf("create endpoint: %w", err)
	}
	c.conferences[meetingID] = true
	for _, ep := range resp.Endpoints {
		if ep.ID == endpointID && ep.Transport != nil && ep.Transport.Transport != nil {
			return ep.Transport.Transport, resp.Sources, nil
		}
	}
	return nil, nil, fmt.Errorf("create endpoint: response missing transport for %q", endpointID)
}

// AcceptAnswer pushes the browser's ICE credentials, DTLS fingerprint and
// SSRCs (parsed from its SDP answer) into the endpoint. The share sources
// <id>-a1/<id>-v1 go only when withShare, which the hub reads from the share
// slot, never from the answer (SCREEN-01 2.4, B1).
func (c *Client) AcceptAnswer(ctx context.Context, meetingID, endpointID string, a *AnswerInfo, withShare bool) error {
	fps := make([]Fingerprint, 0, 1)
	if a.Fingerprint.Fingerprint != "" {
		fps = append(fps, a.Fingerprint)
	}
	sources := make([]MediaSource, 0, 4)
	if a.AudioSSRC != 0 {
		name := endpointID + "-a0"
		sources = append(sources, MediaSource{Type: "audio", ID: name, Sources: []Source{{SSRC: a.AudioSSRC, Name: name}}})
	}
	if len(a.VideoSSRCs) > 0 {
		name := endpointID + "-v0"
		srcs := make([]Source, 0, len(a.VideoSSRCs))
		for _, ssrc := range a.VideoSSRCs {
			srcs = append(srcs, Source{SSRC: ssrc, Name: name})
		}
		sources = append(sources, MediaSource{Type: "video", ID: name, Sources: srcs})
	}
	if withShare && a.ShareAudioSSRC != 0 {
		name := endpointID + "-a1"
		sources = append(sources, MediaSource{Type: "audio", ID: name, Sources: []Source{{SSRC: a.ShareAudioSSRC, Name: name}}})
	}
	if withShare && len(a.ShareVideoSSRCs) > 0 {
		name := endpointID + "-v1"
		srcs := make([]Source, 0, len(a.ShareVideoSSRCs))
		for _, ssrc := range a.ShareVideoSSRCs {
			srcs = append(srcs, Source{SSRC: ssrc, Name: name})
		}
		sources = append(sources, MediaSource{Type: "video", ID: name, Sources: srcs})
	}
	body := ConferenceModify{
		Endpoints: []Endpoint{{
			ID: endpointID,
			Transport: &EndpointTransport{Transport: &IceUdpTransport{
				XMLNS:        "urn:xmpp:jingle:transports:ice-udp:1",
				UFrag:        a.UFrag,
				Pwd:          a.Pwd,
				RtcpMux:      true,
				Candidates:   a.Candidates,
				Fingerprints: fps,
			}},
			Sources: sources,
		}},
	}
	var resp ConferenceModified
	if err := c.do(ctx, http.MethodPatch, c.baseURL+colibriBase+"/"+meetingID, body, &resp); err != nil {
		return fmt.Errorf("accept answer: %w", err)
	}
	return nil
}

func (c *Client) ExpireEndpoint(ctx context.Context, meetingID, endpointID string) error {
	body := ConferenceModify{Endpoints: []Endpoint{{ID: endpointID, Expire: true}}}
	var resp ConferenceModified
	if err := c.do(ctx, http.MethodPatch, c.baseURL+colibriBase+"/"+meetingID, body, &resp); err != nil {
		return fmt.Errorf("expire endpoint: %w", err)
	}
	return nil
}

func (c *Client) ExpireConference(ctx context.Context, meetingID string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	defer delete(c.conferences, meetingID)
	body := ConferenceModify{Expire: true}
	var resp ConferenceModified
	if err := c.do(ctx, http.MethodPatch, c.baseURL+colibriBase+"/"+meetingID, body, &resp); err != nil {
		return fmt.Errorf("expire conference: %w", err)
	}
	return nil
}

func (c *Client) do(ctx context.Context, method, url string, body, out any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, method, url, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("JVB %s %s: %s: %s", method, url, resp.Status, truncate(string(data), 300))
	}
	if out != nil && len(data) > 0 {
		if err := json.Unmarshal(data, out); err != nil {
			return fmt.Errorf("decoding JVB response: %w", err)
		}
	}
	return nil
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "..."
}
