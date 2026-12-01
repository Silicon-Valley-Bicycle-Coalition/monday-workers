# Security policy

These Workers handle donor and member records for the Silicon Valley Bicycle Coalition, so we want
to hear about a weakness before anyone else does.

## Reporting a vulnerability

Report it privately through GitHub:
[open a private advisory](https://github.com/Silicon-Valley-Bicycle-Coalition/monday-workers/security/advisories/new)
(the repository's **Security** tab, then **Report a vulnerability**).

Please don't open a public issue or pull request for a security problem, and don't include real
donor or member data in a report. A description and the steps to reproduce it are enough.

SVBC is a small nonprofit with one maintainer. Expect a first reply within five working days.
There is no bug bounty.

## Scope

- The Worker code, CI workflows and operator scripts in this repository.
- SVBC's deployments of them, on `bikesiliconvalley.org` and its subdomains.

A fork deployed by another organization is that organization's to secure; a flaw in the shared
code is still welcome here.

## Testing

Read the code and test against your own deployment. Don't test against SVBC's production or
sandbox services in a way that reads, changes or deletes anyone's data, sends email, or degrades
the service.
