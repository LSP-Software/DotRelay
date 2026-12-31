# Web application surface

The Next.js application is a dark-only browser client for the one Server Profile its deployment
is bound to. It provides the public landing and GitHub sign-in routes plus a workspace-first shell
for Team, Project, and Environment context. It does not move authentication, authorization,
cryptography, or persistence authority into the web process.

## Visual system and information hierarchy

The UI uses Tailwind CSS and stock shadcn/ui Base Nova components added through the current shadcn
CLI. The application does not maintain light-mode tokens or a parallel bespoke component library.
Its dark operations-console direction uses neutral surfaces, high-contrast text, green for verified
trust/current state, amber for missing trust or Device requirements, and red only for destructive
lifecycle actions. Keyboard focus uses the same high-contrast green ring, and motion respects
`prefers-reduced-motion`.

Example commands (CLI setup, pull, or recovery instructions) are never shown as bare text. A
command embedded in a sentence renders as an inline code chip; a command on its own line renders
as a terminal line with a `$` prompt. Both offer click-to-copy with a hover tooltip and confirm
the copy in place. Highlighting part of a terminal command keeps that part selected.

The workspace presents information in this order:

1. the deployment's Server Profile and Team / Project / Environment context;
2. Server Profile trust, browser session, and Device state as three separate signals;
3. protected-content availability and a stable API problem code when unavailable;
4. Revision continuity metadata;
5. non-secret Membership and resource administration;
6. Device authorization and in-browser recovery entry points.

Desktop navigation is persistent. The sidebar holds the Team switcher, the Team's Projects, and
two pages: **Members** (the Team view) and **Devices and recovery**, which lists this User's
Devices, the recovery methods, and the account settings on one page. The `recovery` and `account`
URL views open that same page. A Project page shows its Environments as tabs and switches
between **Variables** and **History** inside the Environment. Unpublished draft changes appear
in a bar at the bottom of the page with a **Review and publish** action. The same landmarks are
available from a keyboard-operable sheet on narrow viewports, and a skip link moves focus
directly to the workspace.

UI copy names a Shared Value "Team" and a User-defined Value "Only me", and calls the draft
"unpublished changes". These are display labels only; the domain terms in `CONTEXT.md` are
unchanged.

## Trust, session, Device, and cryptography

These states must not be collapsed into one signed-in indicator:

| State                     | Meaning                                                                                                                                                                                                    | Permitted surface                                        |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Server Profile pinned     | This browser recorded a verified trust decision naming the server's canonical origin and stable identity; the decision is stored for that origin-and-identity pair and is never reused for a different one | Credentials may be considered for that profile           |
| Session active            | Better Auth resolved one server-local User                                                                                                                                                                 | Non-secret identity and eligible administration only     |
| Active Device             | This client installation is authorized for that User                                                                                                                                                       | Protected operations may proceed if all other gates pass |
| v3 cryptography available | The closed v3 WebCrypto suite is supported                                                                                                                                                                 | Protected bytes may be requested and processed locally   |

A session never implies an active Device. A GitHub identity never implies a DotRelay Membership.
A web deployment is bound to the Server Profile behind it, and the browser offers no choice of
server. No deployment is trusted by default: before protected content becomes available, the
browser asks the user to confirm the canonical origin and the server's stable identity, and
records that decision for the pair in the browser's durable storage. A recorded decision
survives reloads, is never carried over to a different origin or identity, and a change to
either asks the user to confirm again. Only the development fixture keeps a Server Profile
preview selector, so hosted and self-hosted behavior can both be exercised locally.

A signed-in browser that cannot yet read values opens on a first-run checklist rather than the
project list. The checklist names one current step: confirm the server, and, when the account has
no Team, install the CLI and run `dotrelay init` in a repository (an invitation is the other way
onto a Team). This browser is enrolled as its own Device after that. The checklist says to save a
recovery code once the browser is set up, and that losing every Device and the code leaves values
unreadable. It leaves once the server is trusted, this browser is enrolled, and a Team exists.
With a Team already present, the person can continue to the project list; the checklist can be
opened again until those steps are done. Signing in is not one of the steps that decrypts
anything.

While that checklist is unfinished, the shell refreshes the workspace boundary every two seconds,
and again as soon as the browser tab becomes visible. A step finished in another window — CLI
setup or sign-in enrolling a device, or `dotrelay init` creating the team — moves the highlighted
step without a reload. Creating the team also changes the selected project and restarts the
refresh; later steps do not, so they use the same short poll. After the checklist is finished, the
boundary returns to its ordinary refresh interval.

When the v3 runtime or provider is unavailable, the shell reports the stable
`unsupported_crypto_runtime` or `crypto_provider_unavailable` problem and does not request or
render Manifest lanes, Variable names, Shared Values, or User-defined Values. The permitted surface
is limited to sign-in/out and trust explanation, non-secret Team/Membership and
resource lifecycle metadata, invitation administration, Device authorization, recovery entry,
and stable problem guidance.

## Environment editor workflow

Until the current Environment's Manifest has been read and verified, the editor shows a loading
state instead of an empty Manifest and blocks editing, adding Variables, rollback, and
publication. A failed read is disclosed as a read failure with a retry action; it is never
presented as an empty Manifest or as an editable state, so a populated but unreadable Environment
cannot publish a replacement draft. A verified empty Environment supports genesis creation. Local
edits made while a read is still pending are preserved and layered over the arriving verified
page instead of discarding it.

Once all protected gates pass, the Environment editor displays the verified head, current Project
epoch, Variables, descriptions, and the ownership of each Value lane. Values use password inputs and
remain masked until the active Device explicitly reveals one. The Value is assigned to the input
element rather than rendered into the page, so it is never in the document's markup, where saved
pages, page-capturing extensions, or CSS attribute selectors could read it. A Value the actor cannot change is a
read-only input rather than a disabled one, so it stays focusable and selectable once revealed; the
reason it is read-only is shown under the Variable and linked to the field. Every readable Value
has a Copy control that writes it to the clipboard without rendering it and confirms briefly. A
name filter narrows the list. "Import .env" parses pasted text with the same strict rules as the
CLI, previews which Variables it would add, update, leave unchanged, or skip (with the reason the
actor's role or the draft gives), asks who can read any new Variables, and stages the result into
the draft; nothing is published until the draft is saved, and the pasted text is dropped when the
dialog closes. "Download as a .env file" (in the More actions menu, with Import) warns that the file holds the readable published Values in plain
text, notes Variables without a Value and unpublished draft changes it leaves out, and writes the
file from a client-side Blob whose URL is revoked immediately. "Load latest values" re-reads the
verified head on demand and rebases the draft exactly as the background read does, so unpublished
edits are kept and a teammate's change to a drafted Variable comes back as a conflict. A new Variable requires a valid name
and explicit Shared Value or User-defined Value classification; its definition and initial Value
lane enter the local draft together. Empty Values and absent optional Values remain distinct.
Live Variable names are unique within the Manifest. Deletion creates a tombstone in the draft so
the definition is not silently reused or removed from immutable history.

Review and publish shows the draft Variable diffs and publishes a new Revision. A live protocol session
then encrypts each changed definition and Value lane, signs the v3 mutation with the active Device
key, begins an idempotent operation, stages immutable objects, and finalizes with compare-and-swap
head checks. The client verifies sync object digests, manifest hashes, and revision links before
accepting remote state. A stale head becomes a local conflict: the editor shows the local draft
side and the verified remote side of each contended Variable as a masked comparison with an
explicit reveal, labels whether the difference is a Value, a definition (ownership/description), or
a deletion, and explains the Value and definition consequence of each Keep mine / Use theirs /
Keep my value choice. A choice can be revisited before publication, and retrying the publish
re-runs the approved publication against the re-anchored head rather than only re-arming the
publish gate. When the head moved but no drafted Variable was touched, the teammate's Values are
merged into view at once so the editor never shows stale Values. Other publish failures are
reported by cause (offline or unreachable server, ended session, inactive Device, missing
permission or keys, rotated keys, archived or missing Environment, expired staging, rate limits
(naming the wait the service asked for), an authored-at instant the service refused (pointing at
the device clock), server unavailability, or an invalid publication); every message says the
draft is kept and none advises reloading the page, which would discard it. Every publication
signs an authored-at instant no earlier than this browser Device's activation, its Member's
current Membership activation (both from the Device's own signing trust entry on the boundary),
and the head Revision's authored-at instant, so a slow clock is raised to that floor instead of
producing a Revision the service refuses. Revision signatures are judged against every
Membership period the boundary lists for the author (ADR 0017), so a Member who was removed and
invited back still verifies their earlier Revisions. Rollback is lane-scoped and always publishes a new Revision, so the current head
remains in immutable history. The History card lists the verified Revisions with their authored
time, change kind (naming the target of a Rollback), author, the Variables the Revision changed,
and a short id suffix so a Revision can be referenced without memorizing its full id; the publish
confirmation uses the same short id. The author and changed lanes come from the signed Revision
object of a verified sync page; the author is shown as "You" or by the name in the selected
Team's membership record, as "Unknown member" when the record does not list them, and as
unavailable only when the Revision carries no author. The rollback dialog identifies the target Revision and
previews the masked consequence of the selected lanes — a new Rollback revision that restores
only the chosen Variables — before it is staged. Reading a target Revision's Values shows
progress while the Device resolves them. If the Revision is missing from the Device's verified
history, or an integrity or decryption check fails, the dialog reports the failure with a retry
instead of claiming the Revision is unchanged: only a Variable verified absent from the Revision
is left out of the preview, and a partial read names every Variable it could not resolve so it
cannot imply a complete comparison. The development protected preview uses the same
cryptographic artifact builder but is explicitly local and never reports a service publication.
Archived resources, stale epochs, missing grants, inactive Devices, unsupported crypto, and
untrusted profiles keep the live workflow locked and disclose only actionable gate state.
The live workspace also gates navigation until a usable browser Device and Account Master Key are
present. A returning browser opens a locally sealed copy with its durable Device key; a new browser
sets up its Device and unlocks with a recovery method before it enters the workspace. A lost local
Device key offers replacement instead of leaving the browser in a misleading enrolled state.
A stale Project epoch offers key recovery behind its gate action: the repair re-verifies the
boundary first, so a current grant provisioned by another of the User's Devices or by the CLI
is reused without a new bootstrap. If the keys are still missing, the stored Device keys sign
a fresh grant for the current epoch addressed to the same Device, discarding nothing local;
the restored editor is the reported result. A Device replacement is proposed only when the
stored keys are unusable or the service deactivated the Device, and because replacing the
Device discards the stored keys it requires explicit approval before a new Device is enrolled.
When this browser cannot complete the repair, the gate reports the actions that unblock it:
hand the keys over from another of the User's Devices with the CLI, unlock the account in
a browser Recovery area (a recovery code or a transfer from another device), or have the
Team's Owners and Admins rotate the Project's keys.

Unpublished drafts are retained per Environment while moving among workspace views and across
Projects and Environments within a Server Profile. Any action that would discard unpublished
work — including a Server Profile preview switch in the development fixture — warns first and
offers an explicit discard choice that names the affected Environments and, for a switch that
stays within a Server Profile, the changed Variables. Reloading or closing the page with a dirty
draft raises a `beforeunload` warning; the draft is discarded only if the user confirms. Draft
content stays in memory and is never written to unprotected browser storage in plaintext.

## Role and lifecycle disclosure

The UI derives controls from the persisted Membership role. Owners can manage roles and all
administrative resources. Admins can invite/remove Members and administer Projects and
Environments, but cannot manage owners or admins. Members have view-only access to active Team
content. Disabled controls are accompanied by the active role disclosure; they are not presented as
an API authorization boundary.

Invitation creation accepts a stable GitHub provider subject, never an email or mutable login.
Acceptance is shown as `PENDING_KEY_GRANT` until the complete grant set activates the Membership.
Owners and Admins can cancel a pending invitation from its row after a confirmation; an invitee
can decline an invitation addressed to them, also after a confirmation, next to the accept
action. A Team holds at most 50 pending invitations; inviting past that explains how to make
room. Any Team or invitation call the service rate-limits says how many seconds to wait.
GitHub Repository names and stable ids are descriptive and explicitly do not grant authority.

Removing a Member, changing a Member's role, and revoking a Device each require confirmation.
The removal confirmation names the Member, states that removal is permanent (re-adding needs a
new invitation and a new key share), and warns that it does not revoke keys or Values the Member
already downloaded. A completed removal and a completed Device revocation both show the same
follow-up: rotate each affected Project's key with `dotrelay project rotate` in its repository and
change sensitive Values. Until a rotation commits, the boundary reports the rotation as owed:
Owners and Admins see a non-blocking banner on the Project's environment view naming how many
Members were removed and Devices revoked since when, with the copyable rotate command and a
reminder to change secrets they could read. Members do not see it, and it never blocks
publication. The role confirmation states the old and new role and what the new role
can do. Each row's controls carry the Member's name in their accessible names, and row errors are
announced.

An invitee whose Membership is in `PENDING_KEY_GRANT` is told that an Owner or Admin must open
the Members page and share project keys with them, and to refresh or run `dotrelay pull` afterwards.
Owners and Admins see such a row as "Action needed: share project keys", with a note that their
browser must be set up and unlocked to do it. Owners and Admins can also create an empty
Environment in a Project from the web ("New environment"); the label follows the service's rule,
an existing label is caught before submitting, and the new Environment opens once the refreshed
catalog lists it.

The Members page ends with **Leave team** for everyone and **Delete team** for owners. Leaving
names the rotation the team's owners should run; the last active owner is told to promote
another owner or delete the Team first. Deleting asks for the Team name to be typed and states
that every Member loses access at once and the encrypted data is erased after 30 days.

The **Account** view offers **Export my data**, which downloads the account data JSON from
`/api/v1/account/export` and says that Values come from `dotrelay pull` or `dotrelay export`, and
**Delete account**. Its dialog lists the Teams the account would leave or delete, refuses while
the User is a Team's last active owner, and enables deletion only after `delete my account` is
typed. After deletion the browser forgets that account's Devices and keys, leaves any other
account in it working, and goes to sign-in. A deleted User's
Members row and Revisions read "Deleted user".

Project and Environment archive/restore actions require confirmation. The Environment confirmation
states that archiving retains immutable Revision history while preventing Manifest disclosure.
Project restoration states that a conflicting active stable GitHub Repository linkage fails closed.

## Workspace availability and offline state

The workspace shell loads its context from the Server Profile through the workspace boundary
request. Outside an explicit development fixture (`DOTRELAY_WORKSPACE_FIXTURE=1`), the shell must
never substitute development fixture identity, Teams, Projects, or a signed-in session for a
failed request. A fresh visit that cannot verify the boundary renders a loading state first and
then a recoverable connection error; it shows no identity, Membership, Team, Project, or Device
data until a live or explicitly enabled fixture boundary is verified.

When a previously verified boundary can no longer be refreshed, the shell keeps the last verified
metadata visibly stale, offers a retry action, and reconnects automatically with capped
exponential backoff. A malformed or non-200 boundary response is treated as a failed request:
it can only degrade to the offline or stale state, never to fixture data.

## Public pages

The landing page links the CLI documentation, shows the install and `dotrelay setup` commands as
copyable lines, and states the encryption model plainly: Values are encrypted on the device,
the cryptography is classical (not post-quantum), and each client confirms the server's identity
on first use. Its footer links `/privacy` and `/terms`, which are marked placeholders until the
policies are published and make no policy claims. A signed-in visitor who opens `/sign-in` is
redirected to `/workspace`. Outside development and the explicit fixture, the landing and sign-in
pages require a configured API origin and fail at request time without one rather than pointing
sign-in at a local default.

## Device approval

The `/device` page approves the device authorization code a CLI shows. It checks the code's
status and the browser session together, and renders each outcome as its own state instead of
collapsing them. The GitHub sign-in control appears only when the code is pending and the browser
session is genuinely absent; that sign-in returns to the same code. A pending code offers the
allow action to a signed-in session. Approved and denied codes finish as completed outcomes.
Expired and invalid codes finish with the return-to-CLI instruction to get a new code, and never
send the user back into sign-in. A connection or server failure while checking or approving
preserves the code, reports its state as unknown rather than guessing it, and offers an explicit
retry; an approval that reports a lapsed session or a processed code re-derives the state from a
fresh check. The page asks the user to verify the code their CLI shows instead of asserting where
the CLI is running. The API passes only the stable device authorization error codes (plus
`invalid_request`, `unauthorized`, and `device_code_already_processed`) through its auth
sanitization on the device verify/approve/deny routes; other auth endpoints keep the generic
problem response, and no Better Auth detail text is ever exposed.

## Browser quality boundary

Playwright coverage in `apps/web/e2e/workspace.spec.ts` exercises the public landing/sign-in flow,
role-aware invitation controls, pending key grants, Environment archive/restore confirmation, the
development fixture's Server Profile preview, keyboard and responsive navigation, Revision
history, enrolled Device listing, and the blocked secret-access state. `apps/web/e2e/workspace-offline.spec.ts` adds the
offline and stale connection states: an unreachable, malformed, or non-200 boundary response on
a fresh visit, and a failed refresh that keeps last verified data stale until automatic
reconnection or an explicit retry succeeds. `apps/web/e2e/workspace-draft-protection.spec.ts`
covers unpublished draft protection: drafts survive subview navigation and return, reload/close
warns only while a draft is dirty and keeps or discards it on the user's choice, discard
prompts name the affected Environments and, within a Server Profile, the changed Variables, a
Server Profile preview switch in the development fixture with a dirty draft requires an explicit
discard, and draft Values never appear in browser storage. `apps/web/e2e/workspace-server-trust.spec.ts`
covers the Server Profile trust decision: the confirmation names the canonical origin and the
server's stable identity before the user decides, declining leaves the profile untrusted with no
pin recorded, a recorded decision survives a reload and carries across the development
fixture's previews that share the destination, and a pin is never applied to a different
origin or identity (the pairing itself is covered by the client's storage unit tests). `apps/web/e2e/workspace-history.spec.ts`
keeps the workspace location, URL, and browser history in sync: Back/Forward traverses the
workspace views and the selected Environment, a reload or shared link reopens the visible view
and Server Profile, a link to a deleted Team, Project, or Environment shows a recovery notice
instead of a blank page, and history navigation preserves dirty drafts or, for a Server Profile
rebind in the development fixture, prompts so dismissing it returns to the entry left behind. `apps/web/e2e/workspace-protocol-read.spec.ts` covers the Environment
read states with a live protocol session: a slow initial read shows the loading state instead of
the empty-claim, and a failed read discloses the failure with a retry action while Add Variable,
publishing, and per-Variable edits stay blocked; retry re-enters the loading state.
`apps/web/e2e/workspace-protocol-reread.spec.ts` extends this to a verified read that later
fails: the Variables it loaded stay visible but locked, with each Variable's Value input,
reveal, Set absent, delete, and Undo delete controls disabled until the read recovers.
`apps/web/e2e/workspace-protocol-publish.spec.ts` covers a delayed publication over a live
protocol session: closing the review dialog while the publication is in flight neither cancels
nor misrepresents it, and a Value edited after the submitted snapshot is published stays visibly
marked as an unpublished draft while the published lane clears and the remote baseline becomes
the published snapshot. `apps/web/e2e/device-authorization.spec.ts` covers the device approval
states: a pending code offers the allow action only to a signed-in session and the sign-in
control only when the session is genuinely absent, an expired or invalid code finishes with the
return-to-CLI instruction without re-offering sign-in, an already-approved code finishes as
completed, and a transient check or approval failure preserves the code and recovers through an
explicit retry, including a lapsed session that returns to the sign-in control.
`apps/web/e2e/workspace-stale-epoch.spec.ts` covers recovery after a Project key rotation:
the stale-epoch gate's action recovers the current keys in place with the stored Device keys —
a fresh current-epoch grant signed by the enrolled Device, with no replacement Device and no
approval asked — and the verified read works again from the same session; a current grant
provisioned elsewhere is reused without bootstrapping; a repair the service rejects reports the
owner/admin rotation and CLI hand-off actions that unblock it, naming a rotation still in
progress as its own retryable state; and a deactivated Device proposes a replacement that is
enrolled only after the user approves it, discarding the stored keys for the old Device.
`apps/web/e2e/workspace-small-viewport.spec.ts` covers small-viewport and zoom reachability:
the Add Variable dialog stays inside the viewport on short phone heights and at 200% zoom,
its body scrolls, a focused field — including the last field — scrolls into view above the
pinned footer, and its Cancel/Add actions stay visible, including while the visible
viewport shrinks as an on-screen keyboard raises (Playwright cannot shrink only the visual
viewport, so the keyboard is simulated by resizing the viewport), whether before or after
the field is focused. Desktop and mobile navigation keep Devices and recovery reachable
with a long Project list. `apps/web/e2e/workspace-invitations.spec.ts` covers the Team
invitation lifecycle against the service's API: a failed GitHub login resolution keeps the
form on the login field with an actionable explanation and never creates an invitation, a
rejected creation keeps the resolved identity and the service's error ready to retry, the
Members table reads the Team's persisted record and survives reloads and Team switching,
an invitee who has not joined a Team sees the invitation addressed to them and, after
the service confirms acceptance, the record moves to the pending key-grant state, an invitee
declines after confirming and the invitation disappears, an Owner cancels a pending invitation
after confirming (backing out sends nothing, a refusal stays on the row), and the pending
invitation cap is explained. `apps/web/e2e/workspace-rotation-owed.spec.ts` covers the owed
rotation banner for Owners, its wording for removals and revocations, and its absence for
Members and when nothing is owed.
`apps/web/e2e/workspace-recovery.spec.ts` covers the in-browser Recovery area: the one-time recovery
code displays in an `alertdialog`, a returning browser restores its locally sealed key, and a cleared
browser unlocks and decrypts with the saved code. A wrong secret fails
with one uniform alert that never names which check rejected it, rotating the recovery code retires
the previous one so it stops unlocking, a password set under the old 8-character rule still unlocks but asks to be changed and the form refuses short or common replacements, an encryption password can be added, used after a reload, and
removed, a transfer crosses two browsers (the sender is refused until the person types the key fingerprint the receiving device shows and it matches the keys the server reports for that device, which adds that device to the account's signed Device list, then stages a transfer code that ends with the account fingerprint; the receiver is shown how to get that code from an unlocked device's CLI with `dotrelay device transfer --to` this browser or from this Recovery page in another unlocked browser, refuses a bare transfer id, redeems the code as a one-time
hand-over only when the account's signed roster lists the sender and itself, and an expired or already-used transfer surfaces its own conflict copy), an offline service
offers the retry card, and setup plus the one-time display hold at a phone viewport. `apps/web/e2e/workspace-editor-tools.spec.ts` covers the editor's name filter, reviewed .env
import into the draft, the warned .env download and its contents, Refresh keeping a draft while
loading a teammate's change, cause-specific publish failure messages, and fresh Values after a
no-conflict stale-head publish. `apps/web/e2e/workspace-new-environment.spec.ts` covers creating
an Environment as an Owner and its absence for Members, and `workspace-team-management.spec.ts`
covers the removal and role confirmations, rotation guidance, pending key-grant rows, and
invitation column alignment. Tests observe
browser-visible behavior and never reach into component state.
