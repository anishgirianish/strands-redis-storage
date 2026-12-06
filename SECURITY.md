# Security Policy

## Reporting a vulnerability

Please do **not** open a public GitHub issue for a security problem.

Report it privately through GitHub's
[private vulnerability reporting](https://github.com/anishgirianish/strands-redis-storage/security/advisories/new)
for this repository. Include the affected version, the Redis client library and server you use, and steps to reproduce
if you have them.

You can expect an acknowledgement within a few days. Once a fix is available it is released as a patch version, and the
advisory is published with credit to the reporter unless you ask otherwise.

## Supported versions

Security fixes are released for the latest published version of `strands-redis-storage`.

## Scope

This package stores bytes in a Redis or Valkey server through a client you construct. Securing the server and the
connection — authentication, TLS, network access, ACLs — is the operator's responsibility; the repository README's
[Server requirements and permissions](README.md#server-requirements-and-permissions) section describes a least-privilege
ACL for it.
