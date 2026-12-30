export const MCP_HELP = `keiyaku-mcp — standalone Keiyaku MCP server over stdio

usage  keiyaku-mcp [--help]

Each tool accepts coordinates and business fields as one object. World-only
operations accept cwd but not repo; composite operations accept repo only when
the selected branch uses a Contract repository. Kanshi has no business fields.
Status reads one Contract or Akuma, or the current appointed Contract worktree when omitted.
Unknown fields and incompatible options are usage errors.
By default, relative cwd resolves from the server startup directory. The repo option independently
selects the Contract repository. Tool results share
Keiyaku's CLI text. Routing tools publish compact structured decision facts;
other tools return text only. Show returns Contract terms and the current Arc or
complete Debt detail. Native calls and CLI --json retain complete owner answers.
Errors set isError and carry their classification in _meta["keiyaku/disposition"].
An unsatisfied verification verdict is a normal answer.
Administration and raw import stay on the CLI.

Use keiyaku install antigravity to install the bundled Antigravity plugin.
Each plugin tool request must carry its conversation UUID in the
antigravity.google/conversation_id metadata entry. The plugin resolves omitted
or relative cwd from the current workspace root. Use an absolute cwd when
the host reports multiple roots or none.

Pi uses the shipped Keiyaku extension's native keiyaku_* tools through codemode,
not this server. The extension activates codemode when loaded; SDK hosts must
load codemode themselves. No Keiyaku MCP configuration is needed in Pi.

Other MCP clients can launch the standalone server over stdio, for example:

{
  "mcpServers": {
    "keiyaku": {
      "command": "keiyaku-mcp",
      "exposure": "direct",
      "timeout": 600
    }
  }
}

Exposure applies to the whole server where supported by the client. The client timeout is independent of Keiyaku timeout; wait or verify may need longer.
`;
