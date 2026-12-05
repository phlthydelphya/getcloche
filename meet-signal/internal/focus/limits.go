package focus

// Limits replaces the single MaxParticipants constant (framework §3.5): waiting
// capacity, admitted-member capacity and media-slot capacity are separate
// concepts and scale independently at 50.
type Limits struct {
	Waiting     int // lobby occupancy bound; the S1b lane owns the lobby
	Admit       int // room admission cap: 60 since Slice 8 (50 from P-S, D1 item 8)
	MediaSlots  int // media-slot capacity: the bounded allocator keeps slot holders within it
	MaxPageSize int // clamp for the client-declared page size (25)
	ShareSlots  int // screen-share slots (SCREEN-01 2.3); 0 means sharing is off, shipped value 2
}

// DefaultLimits admits 60 per room and gives all 60 a media slot (Slice 8:
// three passes in a row at 60 on the pooled path, load qualification kit
// section 19). Receivers take pooled receive slots, whose count is fixed
// (PooledAudioSlots, VideoSlots of the page size, ShareSlots), so 60 media
// slots never mean 60 receive slots. A member without a slot holds none until
// one frees (the bounded allocator in package signal). Share slots are
// defaultShareSlots: 2 in shipped and test builds alike (share_slots_*.go).
var DefaultLimits = Limits{Waiting: 0, Admit: 60, MediaSlots: 60, MaxPageSize: 25, ShareSlots: defaultShareSlots}

// VideoSSRCsPerMid is Nv, the most SSRCs an answer may declare on one video
// mid (SCREEN-01 2.4, kit A3): measured 1 by T-C1 (VP8, no RTX or simulcast
// offered). An offer that adds RTX or simulcast reopens it.
const VideoSSRCsPerMid = 1

// DefaultPageSize keeps today's offer shape: 7 tiles + 1 stage = 8 video slots.
// P-2 makes pageSize client-declared per join.
const DefaultPageSize = 7

// AudioSlots is the number of audio receive slots in every offer. It follows
// MediaSlots, not Admit (P-S D1): media-slot capacity is its own number while
// admitted capacity is raised ahead of paging. Moving audio slots onto Admit
// is P-3's change, with paging (P-2) before it.
func (l Limits) AudioSlots() int { return l.MediaSlots }

// VideoSlots is the number of video receive slots: the clamped page plus the
// stage tile, so pageSize + 1 <= VideoSlots(pageSize) by construction.
func (l Limits) VideoSlots(pageSize int) int {
	if pageSize < 1 {
		pageSize = 1
	}
	if pageSize > l.MaxPageSize {
		pageSize = l.MaxPageSize
	}
	return pageSize + 1
}
