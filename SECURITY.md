# Security policy

Cloche is end-to-end encrypted video calling, in public beta at <https://getcloche.app>. If you
find a way to break what it promises, we want to hear about it, and we will treat you as a
collaborator, not a threat.

## How to report

Email **phlthyphresh@getcloche.app**. Please include:

- what you found, and what an attacker could do with it;
- the steps to reproduce it, or a proof of concept;
- the commit, page or build you tested against, if you know it.

Please do not open a public GitHub issue for a security problem. Write in English if you can.

## What happens next

Cloche is run by one person, so these are honest targets, not a service contract:

- We aim to reply within **7 days** to say we have your report.
- We will tell you whether we can reproduce it, and keep you posted as we fix it.
- We ask that you give us **90 days** from your report before you publish, or less if we ship
  a fix sooner. If a problem is being used against people right now, tell us and we will move
  faster.
- When the fix ships, we will say what was wrong on the site, and credit you by the name you
  choose, or not at all if you prefer.

There is no bug bounty. We cannot pay for reports today.

## What is in scope

- The code in this repository: the web client (`client/`), the MLS module (`mls-wasm/`), the
  signalling server (`meet-signal/`), the beta gate (`deploy/beta-gate/`) and the deployment
  files (`deploy/`, `jvb/`, `docker-compose*.yml`).
- The live service at `getcloche.app`, within the limits below.

Things we most want to know about: anything that lets someone read or alter a call they were
not let into; a way into a room without the host's say-so; keys, room passwords or anything
identifying reaching our server or its logs; a way for the server to learn what the browsers
keep from it; and ways around the page's Content Security Policy.

What Cloche claims, and what backs each claim today, is in
[`docs/security/CLAIMS-AND-EVIDENCE.md`](docs/security/CLAIMS-AND-EVIDENCE.md). Its "Not yet
checked" section lists the known gaps; reports that go deeper into one of them are welcome.

## Testing the live service

Please test against your own rooms only, and run your own copy (see the README) for anything
heavy. On `getcloche.app`, do not:

- join, disrupt or record other people's rooms;
- flood the service, or run automated scans that could degrade it for others (denial of
  service);
- attempt social engineering or physical attacks against the people who run it or use it;
- keep or share any data that is not yours, beyond the minimum needed to show the problem.

## Safe harbour

If you act in good faith, follow this policy and stop as soon as you have shown the problem, we
will not take legal action against you or ask anyone else to, and we will say so publicly if
asked. If in doubt about whether something is in bounds, email first.
