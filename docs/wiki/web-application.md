# Web application and trust states

DotRelay's web application is dark-only. The workspace is Team-first, then Project, then
Environment. Stock shadcn/ui components, high-contrast surfaces, green verified-state signals,
amber only when there is a next action, keyboard focus, and reduced-motion support.

## Workspace hierarchy

The sidebar names the current Team and lets you switch. Projects for that Team are listed next to
Team, Devices, and Recovery. You pick a Project, then an Environment, then Variables. Desktop
navigation becomes a keyboard-operable sheet on small screens, and a skip link reaches the main
workspace.

A Project is listed by its linked GitHub owner and name when they are known, otherwise by
the stable numeric GitHub repository id. Environment tabs use the operator-visible label. Device
approval lives at `/device` and is opened from CLI setup or login. A signed-out visitor goes
straight to GitHub and comes back to the Allow step; after a failed sign-in the page shows the
error and a **Continue with GitHub** button instead of retrying.

The Devices page lists every enrolled Device for your User, including CLI
installations, and whether this browser is one of them.

## One next action

The workspace is bound to the Server Profile behind its deployment: the browser never offers a
choice of server. No server is trusted by default: before protected content becomes available,
the browser asks you to confirm the server's exact origin and stable identity. That decision is
saved for that origin and identity in this browser, survives reloads, and is asked again if
either changes.

The interface still tracks four independent gates: Server Profile trust, session, Device, and
cryptography. Being signed in does not authorize a Device. Being known to GitHub does not create a
Membership.

The workspace shows only the next action the person can take. It does not stack overlapping
warnings or API problem codes. A signed-in browser that is not yet usable opens on a first-run
checklist instead of the project list: confirm this server, install and set up the CLI when no
Team exists yet, create the Team with `dotrelay init` (or accept an invitation), then enroll this
browser. The highlighted step is the one to do now. Once this server is trusted, this browser is
enrolled, and a Team exists, the checklist leaves. Someone who already has a Team can continue to
the project list and bring the checklist back. Enroll this browser, trust this Server Profile, sign in, or copy the
CLI command. Command snippets include a Copy control. `dotrelay setup <origin>` enrolls the CLI
Device. Enroll browser enrolls this browser as its own Device, including after the CLI is already
enrolled.
While that checklist is unfinished, the page refreshes every few seconds and again when the tab
becomes visible, so setup, sign-in, and init each show as done without a reload.

There is no reduced-security mode, alternate cryptographic suite, provider fallback, or server-side
plaintext rendering.

## Roles and lifecycle

Owners can manage roles, Members, Projects, and Environments. Admins can invite or remove Members
and administer Projects and Environments, but cannot manage owners or admins. Members can view
this Team's Projects.

Membership Invitations target a stable GitHub subject and expire after seven days. An accepted
invitation stays **Pending key grant** until all required grants activate the Membership.

The Members view shows each Member's account state and fingerprint (ADR 0015): **Verified
account**, **Unverified account** (no signed Device roster yet), or **Account key changed**. This
browser pins each Member's account identity the first time it sees it. **Share project keys**
sends keys only to Devices in the Member's signed roster, and refuses a Member whose account key
changed. **Trust new key** re-trusts a changed key after confirmation; compare the fingerprint with
the Member first. A workspace session also verifies this account's own roster when it loads, and
publishes a new version when this browser holds the Account Master Key and is not listed yet.

Every Member can **Leave team**; owners can **Delete team** after typing its name. The
**Account** view exports the account data as JSON and deletes the account after typing
`delete my account` ([what deletion keeps](account-deletion.md)). A deleted User's rows and
Revisions read "Deleted user".

Archive and restore operations require confirmation. Archiving an Environment keeps immutable
Revision history but hides Variables until restore. Restoring a Project fails closed if another
active Project holds the same stable GitHub Repository linkage.

## Environment editor

The editor is available only after Server Profile trust, WebCrypto, an active Device, required
grants, an active Project and Environment, and a current Project epoch. Values stay masked until
you reveal them on this Device, and a masked Value is never written into the page's markup.

**Sign out** ends the session but keeps this browser's Device and its sealed copy of your account
key, so signing in again restores it. On a shared computer, choose **Sign out and forget this
browser**: it also deletes the sealed account key, the Device keys, and the trust pins, so the next
person to sign in to the same GitHub account gets nothing. Signing in again then enrolls a new
Device that needs the Recovery Code to unlock: a passkey, password, or transfer works only in a
browser that is already set up.

New Variables require explicit ownership. Shared Values are Team-readable. A User-defined Value is
readable only by that User's authorized Devices. Live Variable names remain unique. Deletion stages
a tombstone until publication.

Save changes encrypts changed Values in the browser, then publishes a new Revision. Sync verifies
history before remote state is accepted. Stale heads require a local choice. History lists each
verified Revision with its authored time, change kind, and author where the protocol provides
them, or an unavailable label where it does not, plus a short id suffix. Rollback previews the
target Revision and the masked Variables it would restore, then appends a new Revision rather than
rewinding the head.
