const REPOSITORY_URL = "https://github.com/LSP-Software/DotRelay";
const SCRIPTS_URL =
  "https://raw.githubusercontent.com/LSP-Software/DotRelay/main/scripts";

const BODY = `# DotRelay

> DotRelay shares a project's .env files with a team and with your other machines. Values are end-to-end encrypted on the device before they leave it, so the server cannot read them. The server, web app and CLI are published under AGPL-3.0 with the Commons Clause, and the server can be self-hosted.

- Each project has environments such as development, staging and production, each with its own values.
- Every change is a revision. See who changed what and when, and roll back from the terminal or the browser.
- A value can be marked personal so only your own devices can read it.
- The server never sees variable values, variable names or descriptions, recovery codes or encryption passwords.
- The server does see GitHub usernames, team membership, project, repository and environment names, and when each change was published and by whom.
- Losing every device and the recovery code means the values cannot be recovered.
- The hosted service at dotrelay.dev is in private alpha: sign-in works once a GitHub account is on the list. To ask for access, email support@dotrelay.dev.

## Install the CLI

- macOS and Linux: \`curl -fsSL ${SCRIPTS_URL}/install.sh | sh\`
- Windows PowerShell: \`irm ${SCRIPTS_URL}/install.ps1 | iex\`
- npm: \`npm install -g @dotrelay/cli\`

## Use the CLI

- \`dotrelay setup\`: sign in with GitHub and set up this computer. Pass a server address to use a self-hosted server.
- \`dotrelay init\`: run in a project folder to create the project and a development environment.
- \`dotrelay push\`: upload the local .env, encrypted.
- \`dotrelay pull\`: download the values for an environment. \`--stdout\` prints them instead of writing a file; on a terminal it also needs \`--reveal\`.
- \`dotrelay run -- <command>\`: run a command with the values set, without writing them to disk.
- \`--no-input\` never prompts, for CI and scripts.

## Docs

- [CLI guide](${REPOSITORY_URL}/blob/main/docs/wiki/cli.md): Install, sign-in, every command, CI and deploys, exit codes.
- [Cryptography](${REPOSITORY_URL}/blob/main/docs/wiki/crypto.md): The encryption scheme and key handling.
- [Trust model](${REPOSITORY_URL}/blob/main/docs/wiki/trust.md): What a hostile server can and cannot do.
- [Security policy](${REPOSITORY_URL}/blob/main/SECURITY.md): How to report a vulnerability.
- [Source code](${REPOSITORY_URL}): Server, web app and CLI.

## Optional

- [Privacy policy](https://dotrelay.dev/privacy): For the hosted service at dotrelay.dev.
- [Terms](https://dotrelay.dev/terms): For the hosted service at dotrelay.dev.
`;

export const GET = () =>
  new Response(BODY, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    },
  });
