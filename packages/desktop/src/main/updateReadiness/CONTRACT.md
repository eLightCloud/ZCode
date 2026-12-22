# Desktop update readiness

Desktop Main owns one reversible reservation over all participating windows and their local Hosts. Admission is closed before the first asynchronous probe. Every response uses a fresh transferred port, bound to one participant and one probe. No renderer supplies an installation target or a busy-state override.

An absent or replaced Host, missing responder, loading window, stale reservation or unconfirmed release cannot authorize installation. Before calling the irreversible quit path the owner must check `stillReady()` synchronously. On every earlier failure it calls the returned release function. Release is idempotent and cannot cancel a different attempt. Once quit starts the native teardown owns the processes.

The local scheduler consults the same reservation before forwarding dispatches. Remote runtime shutdown, installation policy, package integrity and durable handoff belong to other owners.
