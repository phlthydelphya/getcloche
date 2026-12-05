// Package focus implements a minimal Jitsi Videobridge Colibri2 REST client.
// meet-signal plays the role Jicofo normally plays: it creates conferences and
// endpoints on JVB, turns JVB's transport reply into an SDP offer, and feeds
// the browser's SDP answer back to JVB.
package focus

// ConferenceModify is the JSON body of POST/PATCH /colibri/v2/conferences[/{meetingId}].
type ConferenceModify struct {
	MeetingID string     `json:"meeting-id,omitempty"`
	Name      string     `json:"name,omitempty"`
	Create    bool       `json:"create,omitempty"`
	Expire    bool       `json:"expire,omitempty"`
	Endpoints []Endpoint `json:"endpoints,omitempty"`
}

type Endpoint struct {
	ID           string             `json:"id"`
	Create       bool               `json:"create,omitempty"`
	Expire       bool               `json:"expire,omitempty"`
	Medias       []Media            `json:"medias,omitempty"`
	Transport    *EndpointTransport `json:"transport,omitempty"`
	Sources      []MediaSource      `json:"sources,omitempty"`
	Capabilities []string           `json:"capabilities,omitempty"`
}

// EndpointTransport serializes as {"ice-controlling":true} in requests and as
// {"transport": {...ice-udp...}} in JVB responses; one struct covers both.
type EndpointTransport struct {
	IceControlling bool             `json:"ice-controlling,omitempty"`
	Transport      *IceUdpTransport `json:"transport,omitempty"`
}

type IceUdpTransport struct {
	XMLNS        string        `json:"xmlns,omitempty"`
	UFrag        string        `json:"ufrag,omitempty"`
	Pwd          string        `json:"pwd,omitempty"`
	RtcpMux      bool          `json:"rtcp-mux,omitempty"`
	Candidates   []Candidate   `json:"candidates,omitempty"`
	Fingerprints []Fingerprint `json:"fingerprints,omitempty"`
	// WebSockets is the bridge-channel (colibri-ws) URLs JVB returns when its
	// websockets are on (the bridge channel behind /bridge); requests never set it.
	WebSockets []string `json:"web-sockets,omitempty"`
}

// Candidate fields are strings in Colibri2 JSON, including numbers.
type Candidate struct {
	Foundation string `json:"foundation,omitempty"`
	Component  string `json:"component,omitempty"`
	Protocol   string `json:"protocol,omitempty"`
	Priority   string `json:"priority,omitempty"`
	IP         string `json:"ip,omitempty"`
	Port       string `json:"port,omitempty"`
	Type       string `json:"type,omitempty"`
	RelAddr    string `json:"rel-addr,omitempty"`
	RelPort    string `json:"rel-port,omitempty"`
	Generation string `json:"generation,omitempty"`
	Network    string `json:"network,omitempty"`
	ID         string `json:"id,omitempty"`
}

type Fingerprint struct {
	Fingerprint string `json:"fingerprint,omitempty"`
	Hash        string `json:"hash,omitempty"`
	Setup       string `json:"setup,omitempty"`
}

type Media struct {
	Type             string         `json:"type"`
	PayloadTypes     []PayloadType  `json:"payload-types,omitempty"`
	RTPHeaderExts    []RTPHeaderExt `json:"rtp-hdrexts,omitempty"`
	ExtmapAllowMixed bool           `json:"extmap-allow-mixed,omitempty"`
}

type PayloadType struct {
	Name       string            `json:"name"`
	ID         string            `json:"id"`
	ClockRate  string            `json:"clockrate"`
	Channels   string            `json:"channels,omitempty"`
	Parameters map[string]string `json:"parameters,omitempty"`
	RTCPFBs    []RTCPFeedback    `json:"rtcp-fbs,omitempty"`
}

type RTCPFeedback struct {
	Type    string `json:"type"`
	Subtype string `json:"subtype,omitempty"`
}

type RTPHeaderExt struct {
	URI string `json:"uri"`
	ID  int    `json:"id"`
}

type MediaSource struct {
	Type    string   `json:"type"`
	ID      string   `json:"id"`
	Sources []Source `json:"sources,omitempty"`
}

type Source struct {
	SSRC uint32 `json:"ssrc"`
	Name string `json:"name,omitempty"`
}

// ConferenceModified is JVB's response body.
type ConferenceModified struct {
	Endpoints []struct {
		ID        string             `json:"id"`
		Transport *EndpointTransport `json:"transport"`
	} `json:"endpoints"`
	Sources []MediaSource `json:"sources"`
}

// defaultMedias advertises exactly what the Latch client supports: opus + VP8,
// single stream each, transport-cc + audio levels. No rtx/simulcast: the frame
// crypto worker and SDP translator stay simple.
func defaultMedias() []Media {
	return []Media{
		{
			Type: "audio",
			PayloadTypes: []PayloadType{
				{
					Name: "opus", ID: "111", ClockRate: "48000", Channels: "2",
					Parameters: map[string]string{"useinbandfec": "1", "minptime": "10"},
					RTCPFBs:    []RTCPFeedback{{Type: "transport-cc"}},
				},
			},
			RTPHeaderExts: []RTPHeaderExt{
				{URI: "urn:ietf:params:rtp-hdrext:ssrc-audio-level", ID: 1},
				{URI: "http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01", ID: 5},
			},
			ExtmapAllowMixed: true,
		},
		{
			Type: "video",
			PayloadTypes: []PayloadType{
				{
					Name: "VP8", ID: "100", ClockRate: "90000",
					Parameters: map[string]string{"x-google-start-bitrate": "800"},
					RTCPFBs: []RTCPFeedback{
						{Type: "ccm", Subtype: "fir"},
						{Type: "nack"},
						{Type: "nack", Subtype: "pli"},
						{Type: "transport-cc"},
					},
				},
			},
			RTPHeaderExts: []RTPHeaderExt{
				{URI: "http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time", ID: 3},
				{URI: "http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01", ID: 5},
			},
			ExtmapAllowMixed: true,
		},
	}
}
