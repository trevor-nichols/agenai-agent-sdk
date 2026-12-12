// ------------------------------------------------------------------------------------------------
//                effectiveConfiguration.ts - Recorded codex-cli 0.167.2 model/list, config/read and permissionProfile/list responses
// ------------------------------------------------------------------------------------------------

// Recorded Codex app-server traffic; message text written by Codex is OpenAI's, under Apache-2.0.
export const CODEX_EFFECTIVE_CONFIGURATION = {
  "source": "Responses of `config/read` (with `cwd`), `model/list` and `permissionProfile/list` (with `cwd`) from codex-cli 0.167.2 without credentials (model entries keep the fields Hostd reads) for the `config.toml` shown in each case; the configuration file path is a fixture value.",
  "permissionProfileList": {
    "data": [
      {"id":":read-only","description":null,"allowed":true},
      {"id":":workspace","description":null,"allowed":true},
      {"id":":danger-full-access","description":null,"allowed":true},
    ],
    "nextCursor": null,
  },
  "modelList": {
    "data": [
      {"id":"gpt-6.1-sol","model":"gpt-6.1-sol","displayName":"GPT-6.1-Sol","description":"Latest workhorse model for coding and everyday work.","hidden":false,"isDefault":true,"defaultReasoningEffort":"low","supportedReasoningEfforts":[{"reasoningEffort":"low","description":"Fast responses with lighter reasoning"},{"reasoningEffort":"medium","description":"Balances speed and reasoning depth for everyday tasks"},{"reasoningEffort":"high","description":"Greater reasoning depth for complex problems"},{"reasoningEffort":"xhigh","description":"Extra high reasoning depth for complex problems"},{"reasoningEffort":"max","description":"Maximum reasoning depth for the hardest problems"},{"reasoningEffort":"ultra","description":"Maximum reasoning with automatic task delegation"}]},
      {"id":"gpt-6-astra","model":"gpt-6-astra","displayName":"GPT-6-Astra","description":"Frontier intelligence for the most demanding work.","hidden":false,"isDefault":false,"defaultReasoningEffort":"low","supportedReasoningEfforts":[{"reasoningEffort":"low","description":"Fast responses with lighter reasoning"},{"reasoningEffort":"medium","description":"Balances speed and reasoning depth for everyday tasks"},{"reasoningEffort":"high","description":"Greater reasoning depth for complex problems"},{"reasoningEffort":"xhigh","description":"Extra high reasoning depth for complex problems"},{"reasoningEffort":"max","description":"Maximum reasoning depth for the hardest problems"},{"reasoningEffort":"ultra","description":"Maximum reasoning with automatic task delegation"}]},
      {"id":"gpt-6-sol","model":"gpt-6-sol","displayName":"GPT-6-Sol","description":"Previous generation workhorse model.","hidden":false,"isDefault":false,"defaultReasoningEffort":"medium","supportedReasoningEfforts":[{"reasoningEffort":"low","description":"Fast responses with lighter reasoning"},{"reasoningEffort":"medium","description":"Balances speed and reasoning depth for everyday tasks"},{"reasoningEffort":"high","description":"Greater reasoning depth for complex problems"},{"reasoningEffort":"xhigh","description":"Extra high reasoning depth for complex problems"},{"reasoningEffort":"max","description":"Maximum reasoning depth for the hardest problems"},{"reasoningEffort":"ultra","description":"Maximum reasoning with automatic task delegation"}]},
      {"id":"gpt-6-luna","model":"gpt-6-luna","displayName":"GPT-6-Luna","description":"Fast and affordable model for easier tasks.","hidden":false,"isDefault":false,"defaultReasoningEffort":"medium","supportedReasoningEfforts":[{"reasoningEffort":"low","description":"Fast responses with lighter reasoning"},{"reasoningEffort":"medium","description":"Balances speed and reasoning depth for everyday tasks"},{"reasoningEffort":"high","description":"Greater reasoning depth for complex problems"},{"reasoningEffort":"xhigh","description":"Extra high reasoning depth for complex problems"},{"reasoningEffort":"max","description":"Maximum reasoning depth for the hardest problems"}]},
      {"id":"gpt-5.6-sol","model":"gpt-5.6-sol","displayName":"GPT-5.6-Sol","description":"Older generation workhorse model.","hidden":false,"isDefault":false,"defaultReasoningEffort":"low","supportedReasoningEfforts":[{"reasoningEffort":"low","description":"Fast responses with lighter reasoning"},{"reasoningEffort":"medium","description":"Balances speed and reasoning depth for everyday tasks"},{"reasoningEffort":"high","description":"Greater reasoning depth for complex problems"},{"reasoningEffort":"xhigh","description":"Extra high reasoning depth for complex problems"},{"reasoningEffort":"max","description":"Maximum reasoning depth for the hardest problems"},{"reasoningEffort":"ultra","description":"Maximum reasoning with automatic task delegation"}]},
      {"id":"gpt-6.1-terra","model":"gpt-6.1-terra","displayName":"GPT-6.1 Terra","description":"GPT-6.1 Terra Codex model.","hidden":false,"isDefault":false,"defaultReasoningEffort":"low","supportedReasoningEfforts":[{"reasoningEffort":"low","description":"Fast responses with lighter reasoning"},{"reasoningEffort":"medium","description":"Balances speed and reasoning depth for everyday tasks"},{"reasoningEffort":"high","description":"Greater reasoning depth for complex problems"},{"reasoningEffort":"xhigh","description":"Extra high reasoning depth for complex problems"},{"reasoningEffort":"max","description":"Maximum reasoning depth for the hardest problems"},{"reasoningEffort":"ultra","description":"Maximum reasoning with automatic task delegation"}]},
      {"id":"gpt-5.6-terra","model":"gpt-5.6-terra","displayName":"GPT-5.6-Terra","description":"Older balanced model for straightforward work.","hidden":false,"isDefault":false,"defaultReasoningEffort":"medium","supportedReasoningEfforts":[{"reasoningEffort":"low","description":"Fast responses with lighter reasoning"},{"reasoningEffort":"medium","description":"Balances speed and reasoning depth for everyday tasks"},{"reasoningEffort":"high","description":"Greater reasoning depth for complex problems"},{"reasoningEffort":"xhigh","description":"Extra high reasoning depth for complex problems"},{"reasoningEffort":"max","description":"Maximum reasoning depth for the hardest problems"},{"reasoningEffort":"ultra","description":"Maximum reasoning with automatic task delegation"}]},
      {"id":"gpt-5.6-luna","model":"gpt-5.6-luna","displayName":"GPT-5.6-Luna","description":"Older fast and efficient model.","hidden":false,"isDefault":false,"defaultReasoningEffort":"medium","supportedReasoningEfforts":[{"reasoningEffort":"low","description":"Fast responses with lighter reasoning"},{"reasoningEffort":"medium","description":"Balances speed and reasoning depth for everyday tasks"},{"reasoningEffort":"high","description":"Greater reasoning depth for complex problems"},{"reasoningEffort":"xhigh","description":"Extra high reasoning depth for complex problems"},{"reasoningEffort":"max","description":"Maximum reasoning depth for the hardest problems"}]},
      {"id":"gpt-5.5","model":"gpt-5.5","displayName":"GPT-5.5","description":"Legacy coding model.","hidden":false,"isDefault":false,"defaultReasoningEffort":"medium","supportedReasoningEfforts":[{"reasoningEffort":"low","description":"Fast responses with lighter reasoning"},{"reasoningEffort":"medium","description":"Balances speed and reasoning depth for everyday tasks"},{"reasoningEffort":"high","description":"Greater reasoning depth for complex problems"},{"reasoningEffort":"xhigh","description":"Extra high reasoning depth for complex problems"}]},
    ],
    "nextCursor": null,
  },
  "cases": {
    "unset": {
      "configToml": "",
      "configRead": {
        "config": {
          "approval_policy": null,
          "approvals_reviewer": null,
          "model": null,
          "model_reasoning_effort": null,
          "sandbox_mode": null,
        },
        "origins": {

        },
      },
    },
    "neverReadOnly": {
      "configToml": "approval_policy = \"never\"\nsandbox_mode = \"read-only\"\n",
      "configRead": {
        "config": {
          "approval_policy": "never",
          "approvals_reviewer": null,
          "model": null,
          "model_reasoning_effort": null,
          "sandbox_mode": "read-only",
        },
        "origins": {
          "sandbox_mode": {
            "name": {
              "type": "user",
              "file": "/home/someone/.codex/config.toml",
              "profile": null,
            },
            "version": "sha256:69cf82b544151bb96e630fd1b15f22acfb2b8902452ae47026c210d427653012",
          },
          "approval_policy": {
            "name": {
              "type": "user",
              "file": "/home/someone/.codex/config.toml",
              "profile": null,
            },
            "version": "sha256:69cf82b544151bb96e630fd1b15f22acfb2b8902452ae47026c210d427653012",
          },
        },
      },
    },
    "granularModel": {
      "configToml": "approval_policy = { granular = { sandbox_approval = true, rules = false, mcp_elicitations = true } }\napprovals_reviewer = \"guardian_subagent\"\nmodel = \"gpt-6-astra\"\n",
      "configRead": {
        "config": {
          "approval_policy": {
            "granular": {
              "sandbox_approval": true,
              "rules": false,
              "skill_approval": false,
              "request_permissions": false,
              "mcp_elicitations": true,
            },
          },
          "approvals_reviewer": "auto_review",
          "model": "gpt-6-astra",
          "model_reasoning_effort": null,
          "sandbox_mode": null,
        },
        "origins": {
          "approvals_reviewer": {
            "name": {
              "type": "user",
              "file": "/home/someone/.codex/config.toml",
              "profile": null,
            },
            "version": "sha256:57bbec9e924a0fb6947ddcf1ab5e6e6da333413e66cfd114e05e471af6a8c051",
          },
          "model": {
            "name": {
              "type": "user",
              "file": "/home/someone/.codex/config.toml",
              "profile": null,
            },
            "version": "sha256:57bbec9e924a0fb6947ddcf1ab5e6e6da333413e66cfd114e05e471af6a8c051",
          },
        },
      },
    },
  },
} as const;
