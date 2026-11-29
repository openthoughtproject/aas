# Security

## Reporting a vulnerability
Report it privately through GitHub: on this repository's **Security** tab, choose **Report a vulnerability**. Please
do not open a public issue, pull request or discussion about it.

A useful report says:
- what an attacker can do that they should not be able to, and from where (an agent in its sandbox, a library or
  tool, a web page, another program on the machine);
- the AAS version (`aas version`), your operating system, and whether you run Basic or Standard mode;
- the steps to reproduce it, or a proof of concept.

You will get an answer in the advisory. Fixes are released before the details are made public, and you are credited
in the advisory unless you ask not to be.

## Supported versions
Only the latest release gets security fixes. The installer refuses to go back to an older version once a newer one
is installed.

## Scope
What AAS protects, against whom, and what it does not do are set out in the
[security page](docs/public/security.md). Reports about something it says AAS does not do (an attacker who already
controls your account in Basic mode, or your machine; data at rest) are still welcome, but are not vulnerabilities.

## Verifying a release
Every release's checksum list is signed with the AAS release key. `install.sh` prints the fingerprint of the key it
trusts; compare it with the fingerprint published with the releases before you install.
