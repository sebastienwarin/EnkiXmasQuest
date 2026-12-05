# Team

The public, mobile-first participant page is reached from the shared QR code.
It reads a public snapshot, lets a participant select a team by color and
submits the word to PocketBase for validation. A random team capability is
stored hashed on the server and only in browser `sessionStorage`; it expires
after 12 hours. Expected answers and hardware identities are never sent to the
page.

Incorrect attempts are persisted idempotently and limited to five per team in
a rolling 60-second window. A correct answer is accepted atomically and only
once, including when several phones submit concurrently. The page does not
simulate the next challenge: “Active ta guirlande !” announces a future
transition, not playable sequence or score behavior.

The PocketBase URL is read from `/admin/runtime-config.json`. `quest/public` SSE
events invalidate the displayed state; the page reloads a REST snapshot on
connect/reconnect and periodically. The QR code is the URL of this page. The
operator must open the `WORD` phase in Admin before teams can join and submit.

If there is no active session, a successful REST snapshot displays
“🎄 La quête n'a pas encore commencé !” and invites participants to return
later. Team selection and submission remain disabled. SSE invalidations and
15-second REST polling discover a newly active session. REST/SSE failures are
reported separately; a successful snapshot with no session is not a sync error.

**Changer d'équipe** remains available after team selection, including after a
win, closure, during the championship and after reload. It clears only the
current tab's local preference and capability, then focuses the selector; it
does not mutate server state. The newly selected team shows its actual state
(victory, an enabled `WORD` form, or a closure result without a form).

## Four physical Buddies

The server requires at least five participants in a session. To exercise four
physical Buddies without bypassing that rule, use a disposable session with
**four physical Buddies plus one simulated Buddy** in Admin. Assign the roster,
wait for all five assignment acknowledgments, start the game and open `WORD`.
From two phones, select the same color and test an incorrect answer, a correct
answer assembled from the Buddy clues, success locking and rejection of a
second submission. Disconnect/reconnect one phone and verify REST/SSE
resynchronization. Archive the test session; do not lower the server minimum.
