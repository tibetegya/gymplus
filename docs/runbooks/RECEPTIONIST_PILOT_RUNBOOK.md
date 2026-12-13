# Receptionist pilot runbook

Audience: front-desk staff and the gym manager at the pilot gym. For backend
operations, see [OPERATIONS.md](OPERATIONS.md).

> **Before the live pilot.** The member app (PWA) and the reception tablet
> screen now exist (one web app: members and staff open the same address).
> They have **not yet been run on the real pilot system**, and the go-live
> checks in the release gate are all still pending. Rehearse with the
> engineer first (§9). Screen names below are the app's own labels.

## 1. What the system decides, and what you decide

- **The server decides entry.** A member is let in only when **all** of the
  following hold:
  - they scanned the **live QR on your tablet** within the last 30 seconds;
  - they are a member of **this** gym, and the membership is active;
  - they used **their own approved phone**;
  - they have a **valid plan** today.
- **You see a minimal event** for every scan: *Checked in* or the reason
  for refusal, the member's first name and last initial (e.g. "Grace A."), and
  the plan's end date. You never see phone numbers, emails or full names on
  the tablet, by design.
- **You decide what happens next** when entry is refused: renew a plan,
  verify ID and approve a new phone, or send someone to their own gym. You
  never override a refusal on the tablet. There is no override button.

**Never accept** any of these instead of a live scan:

- a printed or static QR, or a desk label;
- a screenshot of an old QR, or a code read out over the phone;
- the member's **live pass** screen.

The live pass is a moving code that helps you spot a real app. It is **not**
an entry ticket, and the server never accepts it. Anything except a scan of
the tablet's current QR is refused as *not a live code*.

## 2. Opening the desk (daily)

1. Sign in on the reception tablet with your own staff account (open the
   Gymplus address, `…/reception`). The tablet must be **your approved
   device** (*Device* tab says *This phone is your trusted device*). A new
   tablet is approved the same way as a member's phone (§5), by the manager.
2. Open the *Reception* tab and choose *Front desk* (asked once per tablet).
   A new QR appears; it changes about every 30 seconds and after each scan.
   The screen says *Live* when check-ins arrive in real time. If it stops
   changing, see §6.
3. Check the event list is live: the manager or you do one test scan with a
   member account, and *Checked in* should appear within a few seconds.
4. Keep the **paper fallback list** at the desk (§6): date, time, member
   name, reason, and your initials.

## 3. Onboarding a new member (joining the gym)

1. Point the person to the **wall QR**, the gym's join poster (an owner or
   admin prints it from the *Join QR* tab). They scan it with their phone
   camera, see the gym's name and colours, and sign in with their phone
   number (SMS code).
2. If the gym allows directory join, they can also search for the gym in
   the app. Otherwise the app says *scan the gym's QR* (QR only).
3. After joining, they open *Device* and tap **Register this phone**. The
   first phone of a membership is approved automatically.
4. Taking payment and starting a plan happens outside Gymplus during the
   pilot. Payments are out of scope. Once the manager records the plan, the
   member's pass shows *Ready*.
5. If the wall QR is lost or photographed by someone who should not have it,
   tell the manager. An owner or admin can **rotate** it, which makes the old
   poster stop working immediately, or **revoke** it, which closes QR joining.

## 4. Daily check-in

1. The member scans the tablet's QR **with their phone camera**. It opens
   Gymplus and checks them in. (The app's *Check in* tab explains this.)
2. The tablet shows the result within a few seconds, and so does the member's
   phone:
   - **Checked in.** Let them in.
   - **Refused.** Read the reason on the tablet and follow §5. The member's
     phone shows a matching message with their next step.
3. If they tap twice, or their connection drops and they retry, they get the
   **same** answer, and no second check-in is recorded.
4. If two people try to scan the same QR at the same moment, only one is
   decided. The other is asked to **scan again**; a new QR has already
   appeared.

## 5. Refusals: what you see and what to do

| Tablet shows | Member's phone says (summary) | What you do |
| --- | --- | --- |
| **Membership expired — offer renewal** (with end date) | Your membership has expired. Renew at reception. | Offer renewal. After the manager records the new plan, they scan again. |
| **No active plan — offer a plan** | You do not have an active plan yet. | Offer a plan, as above. |
| **Membership not active — check the account** | Your membership here is not active. Please see reception. | The membership was suspended or ended. Do not admit. Refer to the manager. |
| **Not a member of this gym** (no name shown) | This code belongs to a different gym… | They are a member of another gym. Their own gym is where they check in. Offer to join this gym (§3). |
| **Staff/trainer account — not a member pass** | Staff and trainer access is handled by the gym… | Staff and trainers do not use the member pass. Follow the gym's staff entry rule. |
| **New device waiting — verify ID, approve with its pairing code** | This device is waiting for approval… | Device recovery (below). |
| **Different phone — verify ID before approving this device** | Check-in is linked to your other device… | They should use their usual phone. If it is lost or broken: device recovery (below). |
| **Unregistered device — help them register** / **No registered device — help them register** | This device is not registered… | Help them set up this phone in the app, then device recovery if they already have another approved phone. |
| **Removed device — set up a new device** | This device was removed from your account… | The phone was replaced earlier. Set up the current phone (registration, then recovery). |

When the member's phone says *That reception code has expired*, *was already
used* or *is not a live reception code*, nothing appears on your tablet. Ask
them to scan the **current** QR. After 10 bad scans in 10 minutes the member
is paused from check-in for a few minutes, which stops guessing. Ask them to
wait, or refer to the manager.

### Device recovery (lost, broken or new phone)

1. The member opens Gymplus on the new phone, signs in, and taps *Device* →
   **Register this phone**. The app shows an **8-character pairing code**
   (e.g. `K7QM-3XRP`), valid for 10 minutes. *Show pairing code* makes a new
   one.
2. **If they still have the old phone:** they enter the code on the **old**
   phone (*Device* → *Approve replacement*). You do nothing.
3. **If the old phone is lost:**
   1. Check their **photo ID in person** against the name on their account.
   2. On the tablet, open *Pending devices*, find their new device, type the
      pairing code **shown on their new phone**, tick *Identity verified in
      person*, and tap *Approve device*.
   3. The old phone stops working immediately; the new one is approved.

Rules:

- You cannot approve your own device, a device in another gym, or a device of
  a manager, admin or owner. Staff can only recover members and trainers.
- **Never** read a pairing code to someone over the phone, and never approve
  without seeing the person and their ID.
- Each member has a limit on phone switches (default 2 per 30 days). Over the
  limit you will see *switch limit reached*. Only an owner or admin can
  approve beyond it, and must type a short reason. **Never put personal
  details** (names, ID numbers, phone numbers) in that reason. Write e.g.
  "phone stolen, police report seen".

## 6. Outages and recovery

| Situation | What you see | What to do |
| --- | --- | --- |
| Gym Wi-Fi or tablet internet down | QR stops changing; tablet shows offline | Switch the tablet to mobile data. If there is still no connection after 2 minutes, use the **paper fallback**: check the member's app shows their own *Ready* pass (name, gym, moving code), write name, time and "offline" on the list, admit at your discretion per gym policy, and tell the manager. |
| Members' phones offline | Member cannot scan successfully | Check-in needs the phone online. Workouts can still be logged offline and sync later. Use the paper fallback for entry. |
| Events stop appearing but QR still changes | Scans succeed on phones, tablet list is stale | Reload the desk screen; it catches up on missed events. If it is still stale, use the member's phone result (*Welcome in!*) and tell the manager (SEV-2). |
| Tablet says *device not trusted* / *forbidden* | Cannot show a QR | Your tablet was removed or your role changed. Ask the manager to approve the tablet again. Meanwhile use the paper fallback. |
| Server down for everyone | Errors on tablet and phones; the app may show an error code | Paper fallback. Call the on-call number (§7) with the **time** and any **error code / request id** shown. |
| Exercise list not loading | Members report "catalogue unavailable" | Not an entry problem. Members can still log workouts. Report as SEV-2. |

After an outage, give the paper list to the manager. Nothing needs re-entering
on the tablet. Workouts logged offline sync by themselves when the phones are
back online.

## 7. Escalation

| Who | When |
| --- | --- |
| Gym manager | Any refusal you cannot resolve; renewals and plans; switch-limit overrides; suspicious behaviour (screenshots, someone using another person's phone) |
| On-call engineer (number on the desk card) | Tablet cannot show a QR for more than 5 minutes; events not appearing; errors on many phones; anything that looks like another gym's or another member's data on your screen (**treat as urgent**) |

When you report a problem, give the desk, the time, what the screen said and
the error code or request id if shown. **Do not** send photos of the tablet
or of member screens through chat apps. They show member names.

## 8. Privacy requests and data erasure

- If a member asks for their data, or asks to be deleted, **do not** try to do
  it yourself and do not promise a time.
- Write down the request date and how to reach them, and pass it to the
  manager the same day. The manager opens a ticket, and the engineer performs
  the erasure (operations runbook §7).
- After erasure the person can no longer check in, and their name disappears
  from past events on the tablet.

## 9. Rehearsal script (before go-live)

Ask the engineer to start the rehearsal system on a laptop with
`npm run dev` (operations runbook §12). It loads the fictional rehearsal
gyms, which must never be loaded into production, and prints sign-in links.
The laptop browser is the tablet (R1 owner link); each extra browser profile
is one member's phone.

On the laptop, rehearse: opening the desk (§2: register the tablet, choose
the desk, see the QR and *Live*); a fresh sign-up joining by directory search
(§3); Nora Nodevice registering her phone and seeing her *Ready* pass; and
Nora on a second profile as a "new phone" for device recovery from *Pending
devices* (§5). Scanning a QR needs a real phone camera and the app on HTTPS,
so join-by-QR and check-in (§4) are rehearsed on the HTTPS staging deployment
(operations runbook §12) with real phones. The rows below whose result
depends on a phone the rehearsal data already approved (Rehema, Lukas, Peter,
Samuel, Robert, Daisy) are walked through by the engineer with the API test
harness, which proves every row end to end
(`tests/api/w5-rehearsal-seed.test.ts`); the tablet wording is the same.

| Rehearsal Gym Kololo account | Expected tablet result |
| --- | --- |
| Rehema Ready (ready-r1 phone) | Checked in |
| Lukas Lapsed (lapsed-r1 phone) | Membership expired — offer renewal |
| Peter Pending (new phone, pending-new-r1) | New device waiting → practise device recovery with ID check |
| Nora Nodevice (any new phone) | Unregistered device → help register |
| Samuel Suspended | Membership not active |
| Robert Ready from Rehearsal Gym Ntinda | Not a member of this gym (no name shown) |
| Daisy Dual (member of both gyms) | Checked in (after choosing this gym in the app) |
| Fresh sign-up | Join via the wall QR (owner rotates it first); directory join to the QR-only Ntinda gym is refused |

Also rehearse §6 (pull the tablet's network for 2 minutes and use the paper
list) and §8 (a mock erasure request handed to the manager).
