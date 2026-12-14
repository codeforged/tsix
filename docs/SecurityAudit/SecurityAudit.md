# TSIX Security Audit

**Document type:** Public security posture summary
**Date:** 2026-12-08
**Status:** Current — hardening program in progress
**Audience:** Users, prospective users, integrators, and contributors
**Disclaimer:** TSIX is experimental software. This document describes process and status
only; it is not a warranty, certification, or assurance of fitness for any purpose. See
the [README warning](../../README.md#security-status-experimental).

> [!NOTE]
> This summary deliberately omits finding-level detail: affected code paths, reproduction
> steps, per-item severity, and remediation specifics. TSIX is open source, so that detail
> is published only after the corresponding fixes have shipped. Questions about what can
> be shared go through [SECURITY.md](../../SECURITY.md).

**At a glance**

- TSIX was security-assessed on purpose and early — before wide adoption, which is the
  cheapest possible moment to correct fundamentals.
- A large share of what the assessment found is already fixed, and much of it is verified
  on a real node and a real device. This includes the first protocol revision: an
  encrypted, authenticated network layer (MQTNL2) and a new dashboard pairing handshake.
  What is enforced today is listed in section 4, each with its limits.
- Every remaining item has a plan, a test, and a release gate attached to it. The
  experimental label is removed only when those gates are met.
- The full record is kept privately and revisited for publication once the fixes ship.

## 1. Why this document exists

TSIX is built in the open by a small team, and we treat security as part of the
engineering rather than a chore that follows a release. That means three things:

- we look at our own code adversarially, on purpose, and write down what we find;
- we fix it in reviewable steps, with a test that proves each fix;
- we say what we found and what we fixed, so users can judge the project on evidence.

This document is the public record of that process. It is written for people deciding
whether to build on TSIX, and its message is simple: **the hard questions have been asked
early, the answers are being implemented, and the project is on a defined path to a stable
security posture.**

The detail behind each item is held privately by the maintainers and will be considered
for publication once the release gates in section 9 are met.

## 2. What the assessment found

The assessment did what a good assessment should: it found real weaknesses in young code,
grouped them into a small number of recurring themes, and turned each theme into a shared
design instead of a dozen local patches. That is the healthy outcome — the same root cause
fixed once, everywhere, with regression tests guarding it afterwards.

The important part is timing. This review happened **before** TSIX was pushed into wide
use, while protocol changes were still cheap and no field devices depended on the old
behaviour. Findings that would be expensive and risky to fix in a mature deployment are
being fixed now, at the lowest possible cost.

Progress is tracked item by item, each with a status and a verification step, and the
trend points one way: fixed items outnumber open ones, and the open ones are concentrated
in a few larger design changes rather than a long tail of small problems.

## 3. Where TSIX stands today

- TSIX is **experimental**. The security status section in the
  [README](../../README.md#security-status-experimental) is the authoritative,
  user-facing list of what is not protected yet. It is kept honest on purpose.
- The hardening work runs as one coordinated program, not as scattered patches, because
  several findings share the same root cause and are best solved by one design each.
- Fixed items are already exercised in daily use: real TSIX nodes boot, log in, transfer
  files, install packages, mount network filesystems, carry IoT sessions, and receive OTA
  updates to an ESP8266 device — each passing its manual checks after the changes. Two
  nodes and an ESP8266 device also run over the new encrypted network layer.
- The first protocol revision has landed: network-layer encryption and authentication
  (MQTNL2), replay protection in the session layer, and a dashboard pairing handshake
  with a pinned server key. It is implemented in the node, the ESP firmware library, and
  the dashboard app. Parts of it are still being verified on hardware (ESP32, OTA over
  MQTNL2, the dashboard app end to end).
- The remaining work is the part that changes fundamentals: cryptographic node identity
  (so that an address proves who sent a packet, not only that the sender belongs to the
  network), the firmware signing chain, an offline signing key for official packages, and
  the sandbox boundary.
- Nothing is called "done" on the strength of a patch alone. Every item needs a
  regression test, and anything that touches privilege, the protocol, OTA, or mounts also
  needs a run on real hardware.

## 4. Defense in depth: what TSIX does protect today

Confidence should rest on what is actually in place, not on a promise. These are the
security behaviours the code enforces right now. Each one states its own limit, because a
guarantee without a boundary is marketing.

**Secure by default.** The remote shell and file-copy daemons do not start on a fresh
boot; you opt in to each one. NetFS is never started by default. The default
configuration does not expose a remote shell or a file server without an explicit
decision by the operator.

**No default credentials.** The installer refuses to finish with the shipped root
password; remote login as the built-in account with the default password is rejected
outright, and repeated failed logins are cut off instead of being allowed to continue
indefinitely.

**Encrypted, authenticated network layer (MQTNL2).** An interface that joins an MQTNL2
network encrypts and authenticates every frame with a key derived from the network's join
code, rejects replayed frames, and drops anything that fails these checks before it
reaches the protocol stack or an application. Other users of the same MQTT broker cannot
read or inject traffic on that network, including ping, plain messages, and OTA
transfers. When two nodes claim the same address on one network, the conflict is detected
and the interface stops sending instead of mixing traffic. The join code is stored inside TSIX, readable by root only.
*Limit:* MQTNL2 keeps outsiders out; it does not tell members of the same network apart.
Any device or app holding the join code can claim any address on that network until
cryptographic node identity ships. MQTNL2 is enabled per interface; an interface without a
join code, and the tunnel driver, still use the older unencrypted format.

**Replay protection in sessions.** Encrypted application sessions (remote shell, file
copy, IoT devices, the dashboard) reject a message that has already been accepted, on top
of the protection the network layer gives. *Limit:* on the ESP firmware and in the
dashboard app, incoming session messages rely on the MQTNL2 network layer for replay
protection.

**Remote shell sessions bound to the server (TSSH v2).** When both ends are current, the
session key is tied to a fresh value chosen by the server, so a recorded session cannot be
replayed into a new one. A single remote command (`tssh user@host command`) is only
accepted this way, and runs only after the normal password login, with that user's
privileges. *Limit:* older clients are still accepted unless the daemon is started with
`--require-v2`, and their sessions do not get this protection.

**Dashboard pairing with a pinned server key.** A dashboard client is configured with a
dashboard code that carries the fingerprint of the server's key; the app checks the
server against it before sending anything derived from the PIN, and the PIN travels only
inside the encrypted handshake. The node stores a slow, salted verifier instead of the PIN
itself, and limits guesses per dashboard, not per network address. *Limit:* the PIN is
still short. It protects against guessing within the attempt limit, not against someone
who has the dashboard code and unlimited time on a stolen device. The dashboard app has
not had its own security review yet.

**Remote peers are identified by key, not by address.** Interactive login and file copy
verify the server's host key against a pinned record before any credential leaves the
client. If a key changes, the connection stops with a loud warning rather than continuing
silently. *Limit:* the first connection to a new server is trusted on first use; check the
fingerprint out of band if that matters to you.

**Packages are signed, and trust is pinned.** The signing key is kept separate from the
host key, the client computes fingerprints itself instead of trusting the one a server
sends, and a repository whose key changes is refused rather than silently re-trusted. A
third-party repository is pinned the first time you add it, and can be verified out of
band against a fingerprint. The signature covers the metadata that decides what gets
executed, including post-install hooks. *Limit:* an official, offline-held signing key
for project packages is not in place yet, so every repository, including the project's
own, is trusted on first use.

**Updates require intent.** Firmware downloads only open after a valid, short-lived
activation key generated from a secure random source; guesses are rate-limited, sessions
expire on their own, and the daemon only serves from the firmware directory. Host-side
update files are staged in a root-only directory. *Limit:* firmware is not yet a signed
artifact, and the device does not verify who sent an image. On MQTNL2 that narrows the
risk to members of your own network; until signing ships, keep OTA on a network you
control.

**Secrets live inside TSIX, not on the host.** Configuration is split: the host-side boot
file holds only what is needed before the root filesystem is mounted, while broker
credentials, tunnel keys, and network join codes live inside TSIX in root-only files. The
node refuses to use a secrets file that is not owned by root or is readable by others, and
distribution builds never include them. *Limit:* when the root filesystem is a host
directory (a development mode), file ownership comes from the host, so this check only
warns.

**Network file sharing is opt-in and caged.** The NetFS daemon refuses to start without a
key (an explicit test-only mode exists, and it forces the export read-only). It drops
privileges before serving, to the account named on the command line or to the owner of
the exported directory, and remote filesystems are mounted `nosuid` by default, so a
remote binary cannot carry privilege into your node. *Limit:* a directory owned by root
and exported without naming an account is still served as root, with a warning. Access is
per shared key, not per client identity.

**Permissions are enforced in the kernel, not by convention.** Every file operation is
checked against uid, gid, and mode at the syscall layer, including search permission on
every parent directory; capturing network traffic is limited to root or members of the
`netsniff` group, and decrypted capture to root; an owner's rights do not silently
fall through to group or other, and deleting a file is decided by the directory it lives
in. Every local message carries the kernel's own attestation of who sent it; the IoT
stack's control channel accepts only root or members of its administrative group, not any
local process that asks. Host capabilities are granted to applications by root-owned
trusted path, never because of what they are named. *Limit:* the application sandbox is
not yet a hard boundary between local users of the same node; only give TSIX accounts to
people you trust. The traffic-capture restriction has been checked on a real node. The
parent-directory check is covered by tests, including a run against a copy of a real node
image, but has not yet been exercised in interactive use.

**Keys are generated locally, never shipped.** Each installation creates its own host
keys, network secrets, and state with a cryptographically secure RNG; private material
stays out of the repository, and `.gitignore` guards the known locations. Hard-coded
shared keys from older tools have been removed.

**Fixes stay fixed.** Every item above is exercised by a regression test in the project
suite. CI is configured to run that suite on two Node.js versions and to scan for
accidental secrets on every pull request; its first runs on GitHub are still being
verified. That is the mechanism that keeps this list true over time — see sections 7
and 8.

**How to check us:** run `npm test`, read the tests next to the code they protect, and
look at the commits that name the item they close. A claim you cannot verify in an
open-source project is not worth much; these you can.

## 5. Scope

### Covered by the assessment

| Area | What was reviewed |
|---|---|
| Kernel core | Syscall dispatch, scheduler interaction, and the permission manager, with emphasis on privilege transitions, message passing, and permission checks |
| Userland isolation | The worker/sandbox boundary and the way host capabilities are granted to applications |
| Lantana IoT stack | Listener, ingest path, device sessions, distributor, and dashboard server |
| Remote access | The TSSH client and daemon, and the SCP client |
| File services | `scpd`, and the NetFS daemon, server, and client |
| Package management | The TPKG client and daemon, package metadata, signing, and trust handling |
| Update and firmware path | The OTA daemon and host-side update application, plus the OTA part of the ESP firmware library in `platformio/` |
| Networking | The MQTNL protocol and driver, addressing, and broker configuration handling |
| Release hygiene | Default configuration, credential handling, secret scanning, and CI test enforcement |

The protocol revision (MQTNL2, session replay protection, dashboard handshake v2) was
designed and implemented by the hardening program in response to these findings. It has a
written specification and test vectors shared by the node, the firmware, and the app, but
it has not yet had a separate review of its own.

### Not covered by this assessment

- Third-party MQTT brokers or other external services.
- Attacks that require an already-compromised host machine.
- Bundled applications not listed above (for example DOME, vpns, crond, mysqld,
  telechat, and the Asteracea window manager).
- The Flutter dashboard application. It now implements MQTNL2 and the new dashboard
  handshake, which makes a dedicated review of its cryptographic code a priority; that
  review has not been completed.
- The rest of the ESP firmware library (device sessions and the MQTNL2 port), and the
  ESP32 side in general. They are scheduled for review together with the remaining
  protocol work in section 9.

Coverage limits are stated so that the report is not read as broader than it is.

## 6. How the assessment was done

The assessment was a **static review of the TypeScript sources, the OTA part of the ESP
firmware library, and the release configuration** against a fixed revision, with spot
re-validation against later revisions as fixes landed. No runtime exploitation, fuzzing,
or independent penetration test was performed.

The review was guided by the following threat-model assumptions:

1. **The MQTT broker is untrusted.** A shared or free broker is assumed to be readable and
   writable by other parties. Broker ACLs are treated as optional defense in depth, not as
   a security boundary.
2. **Protocol addresses are not identities.** An address observed on the network is never
   sufficient evidence of who sent a message, and addresses may collide by accident.
3. **Local users on one node are mutually untrusted.** Sandboxing and inter-process
   boundaries are security boundaries.
4. **Dashboard clients are remote parties.** People who only use a dashboard have no
   account on the node; the dashboard path is the main surface that faces the internet,
   and one client's dashboard must not reach another client's data.
5. **Open-source distribution shapes defaults.** Anyone can read the code, and users are
   assumed not to read security documentation, so secure defaults matter more than
   documented workarounds.

Each finding was rated qualitatively as Critical, High, Medium, or Low based on
exploitability and impact. Severity counts and the findings themselves are part of the
private record.

## 7. How a finding becomes a fix

The audit matters less than what happens after it. Every item runs the same short loop,
and that loop is what makes the result durable:

1. **Reproduce first.** A failing test is written before the change, so the weakness is
   demonstrably real and the fix is demonstrably effective.
2. **Fix the root cause, not the symptom.** Findings that share a pattern get one shared
   helper or design, so the same class of mistake cannot reappear in a neighbouring
   component.
3. **Keep the test forever.** Every fix leaves a regression test in the suite, so a
   contribution from outside cannot quietly reopen a closed item.
4. **Verify where it counts.** Anything touching privilege, the protocol, OTA, or mounts
   is also exercised on a real node and a real device.
5. **Write it down.** Each item keeps its status, the change that closed it, and anything
   consciously deferred.
6. **Never buy a green suite with a weaker check.** Tests are not disabled or relaxed, and
   no security bypass is added to make a test pass. If an old test relied on unsafe
   behaviour, that test is corrected and the reason recorded.
7. **Change the wire format deliberately.** Protocol-affecting work is batched into as few
   revisions as possible, coordinated with the firmware library and the dashboard client,
   and backed by shared test vectors that all three must match. Older peers fail loudly
   instead of silently misbehaving: the old dashboard handshake is rejected with a clear
   error, and MQTNL2 frames are not understood by the old format.

## 8. Verification in practice

Three layers back each other up:

- **Automated regression tests** for every fixed weakness, running with the project suite.
  Protocol code also checks the node, firmware, and app copies of its shared test vectors
  against each other, and the firmware can run those vectors on the device itself.
- **Continuous integration** configured for every pull request and `main`: the test
  matrix on two Node.js versions, plus secret scanning so credentials cannot slip into the
  repository. Its first runs on GitHub are still being verified.
- **Manual testing on real hardware** for kernel-boundary, privilege, protocol, OTA, and
  NetFS changes — real TSIX nodes and an ESP8266 device, not a mock.

Limits, stated plainly: a static review plus unit tests cannot prove TSIX is free of
weaknesses. Independent review, a review of the dashboard app, and ESP32 testing are still
outstanding and are on the plan.

## 9. Progress and release gates

The hardening work is one coordinated effort rather than scattered patches, so the design
changes land together. The gates below are the promise users can hold us to:

| Milestone | What it means |
|---|---|
| **Now** (experimental) | Immediate high-impact items fixed, secure defaults in place, credentials handled properly, the first protocol revision (MQTNL2, session replay protection, dashboard handshake v2) implemented, release hygiene (`SECURITY.md`, CI and secret scanning configured) in place, and the README stating exactly what is not protected yet. Most tracked items are already in this state. |
| **Public preview** | Everything above, plus CI verified on GitHub, the protocol revision verified on all supported hardware and in the dashboard app, and the remaining medium-effort items closed. Announced and recommended for experimentation. |
| **Stable 1.0** | Every Critical and High severity item closed, including signed firmware, cryptographic node identity, and the sandbox revision; the firmware and dashboard reviews finished. Only then is the experimental label removed. |

The detailed record holds per-item status and evidence. It is not reproduced here for the
reason given at the top of this document.

## 10. What this means for you right now

TSIX is already genuinely useful for what it was built for: learning how an OS works,
teaching, prototyping, and hobby IoT on a network you control. It is **not** yet a
hardened platform for hostile networks, and we would rather say that clearly than let
anyone find out the hard way.

If you want to use it today, these keep you on the safe side — most are already the
default or a single setting:

- Put every node, device, and dashboard app on an MQTNL2 network (the installer offers to
  create or join one; `tsix-net` manages it). This matters most on a public or shared
  broker.
- Treat the network join code like a password: anyone who has it is a member of your
  network. Do not post it or its QR code, and rotate it if it leaks.
- Prefer your own MQTT broker with authentication and TLS over a public or shared one, and
  give each node a unique hostname. This is an extra layer, not something TSIX security
  relies on; ESP devices cannot yet log in to a broker that requires a password.
- Change default credentials during installation.
- Leave remote-access daemons off unless you actually need them, and start NetFS only with
  a key and an explicit account to serve as.
- Treat remote terminal, remote filesystem, and OTA as conveniences for trusted networks,
  not as hardened remote administration.
- Stay on the latest `main`, and update the ESP firmware and dashboard app together with
  the node; fixes land there first.

The [README security status](../../README.md#security-status-experimental) is the
authoritative list of what is still unprotected.

**The short version:** TSIX is a young system that has already been through a serious
security review, is fixing what that review found at the root, and refuses to call itself
stable before the evidence is there. That is not a promise that nothing will ever go
wrong; it is the set of habits that make a project worth trusting over time.

## 11. How you can help

- **Report privately.** Use GitHub private vulnerability reporting as described in
  [SECURITY.md](../../SECURITY.md); do not put details in a public issue.
- **Known limitations count too.** If a documented limitation turns out to have more
  impact than the README suggests, or a practical exploit path, that is a real finding.
- **Contribute tests.** A failing test for a suspected weakness is as valuable as a fix,
  and it fits the workflow above.
- **Review the protocol.** The MQTNL2 specification and its test vectors are in the
  repository; a second pair of eyes on new cryptographic code is especially welcome.
- **Read the diffs.** Security work is done in reviewable commits that name the item they
  close; scrutiny from outside makes the process stronger.

## 12. Document history

| Date | Version | Change |
|---|---|---|
| 2026-12-14 | 1.5 | Added remote shell sessions bound to the server (TSSH v2) to section 4, including remote commands behind the password login, checked between real nodes. |
| 2026-12-08 | 1.4 | Added two kernel permission checks to section 4 (parent-directory search permission, restricted traffic capture); the capture restriction is checked on a real node, the directory check not yet in interactive use. Clarified that a private broker is optional and that ESP devices cannot log in to one yet. |
| 2026-11-29 | 1.3 | Brought up to date with the first protocol revision: MQTNL2 network layer, session replay protection, dashboard handshake v2, and secrets moved from the host into TSIX. Corrected the NetFS, sandbox, local IPC, and CI statements in section 4 and added their limits. Scope now names the parts of the firmware library that were reviewed, and the threat model includes dashboard clients. Release gates and user advice updated. |
| 2026-11-29 | 1.2 | Added section 4, "Defense in depth: what TSIX does protect today" — implemented, user-verifiable behaviours with their limits; renumbered following sections. |
| 2026-11-29 | 1.1 | Reframed as a public posture summary for users and prospective users: emphasis on process, verified progress, and release gates. Finding-level detail withheld. |
| 2026-11-29 | 1.0 | First public summary, covering the assessment started on 2026-11-27 and remediation work through this date. |
