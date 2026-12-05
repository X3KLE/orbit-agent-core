# Security policy

orbit-agent-core runs model-chosen tool calls on a real machine. Please report anything that lets a call get past the policy, for example:

- escaping the workspace
- writing a protected path
- getting a denied command to run
- `web_fetch` reaching a private address
- defeating file locks or undo

Please report it privately through the repository's **Security → Report a vulnerability** page (GitHub private vulnerability reporting), not in a public issue.

Include the version, platform and shell, plus the smallest tool call or command that shows the problem. You can expect an acknowledgement within a week.

The policy is a permission layer, not a sandbox. A command that the policy allows can do anything the user account can. Reports of that kind are expected behaviour, not vulnerabilities.
