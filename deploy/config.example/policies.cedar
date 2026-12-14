// What no run may do, whatever the configuration allows; see docs/mcp.md.
// Written in Cedar (https://docs.cedarpolicy.com), with `forbid` only.
// After a change: docker compose restart egress
//
// @id("own-repository")
// @reason("Only issues of the project's own repository")
// forbid (principal, action == Action::"callTool", resource in Server::"issues")
// unless { context.arguments has repo && context.arguments.repo == principal.project };
