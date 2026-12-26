/** What programs can call, for tools that read OpenAPI. Served at /openapi.json. */

const REFUSALS = {
  missing_key: "The key is wrong or switched off.",
  key_may_not_rent: "The key was made without renting.",
  key_limit: "More than the key may still spend today. availableUsd says what is left.",
  insufficient_credit: "The balance does not cover the whole time.",
  compute_unavailable: "Renting is closed right now.",
  compute_restricted: "Renting is closed right now.",
  unknown_machine: "There is no such machine.",
  unknown_program: "There is no such program.",
  program_does_not_fit_machine: "The program needs the other kind of machine: gpu or cpu.",
  machine_too_small: "The program needs a GPU with more memory.",
  no_capacity: "That machine is sold out right now.",
  capacity_limit: "Too much is rented from us at once. Try less time, or later.",
  open_job_exists: "The account already has a machine. One at a time.",
  invalid_ssh_key: "That is not a public SSH key.",
  invalid_request: "Something is missing or has the wrong form.",
  rate_limited: "More than 60 requests or 10 orders in a minute.",
  not_found: "The key has no such rental.",
  key_may_not_use_disks: "The key was made without the use of kept disks.",
  unknown_disk: "There is no such disk.",
  disk_in_use: "Another machine has the disk. Stop that one first.",
  disk_not_ready: "The disk is still being made. Try again in a minute.",
  disk_unpaid: "The disk is not paid for any more.",
  no_capacity_near_disk: "That machine is sold out where the disk is.",
  not_running: "Only a machine that runs can get more time.",
  too_late: "Less than a minute is left.",
  max_length: "Longer than a rental may last in all.",
};

const text = (description: string) => ({ type: "string", description });
const maybe = (description: string) => ({ type: ["string", "null"], description });
const usd = (description: string) => ({ type: "string", description, examples: ["0.359905"] });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: object) => ({ "application/json": { schema } });
const ok = (description: string, schema: object) => ({ description, content: json(schema) });

const refused = { description: "Refused. `error` says why.", content: json(ref("Refusal")) };
const refusals = { "4XX": refused, "5XX": refused };
const checkRefused = { description: "Refused. `error` says why.", content: json(ref("CheckRefusal")) };
const check = (operationId: string, summary: string, request: string) => ({
  post: {
    operationId,
    tags: ["Checks"],
    summary,
    requestBody: { required: true, content: json(ref(request)) },
    responses: { "200": ok("The verdict", ref("Verdict")), "4XX": checkRefused, "5XX": checkRefused },
  },
});
const lookup = (operationId: string, summary: string, answer: string) => ({
  post: {
    operationId,
    tags: ["Checks"],
    summary,
    requestBody: { required: true, content: json(ref("OneAddress")) },
    responses: { "200": ok("The answer", ref(answer)), "4XX": checkRefused, "5XX": checkRefused },
  },
});
const counterparties = {
  type: "array",
  maxItems: 100,
  items: { type: "string" },
  description: "Addresses you already deal with, to spot look-alikes.",
};
const aiRefusals = {
  "4XX": { description: "Refused, in the form OpenAI’s own API uses.", content: json(ref("AiRefusal")) },
  "5XX": { description: "The AI is unavailable.", content: json(ref("AiRefusal")) },
};
const rentalId = {
  name: "id",
  in: "path",
  required: true,
  description: "The id of a rental this key made.",
  schema: { type: "string" },
};

export const OPENAPI = {
  openapi: "3.1.0",
  info: {
    title: "Noderune",
    version: "0.5.3",
    description:
      "Rent machines, ask the private AI and check transactions with an API key. Machines and answers are paid from the balance of the key’s owner, never more in a day than the limit of the key. Checks are free.",
  },
  servers: [{ url: "https://noderune.com" }],
  externalDocs: { url: "https://noderune.com/docs/gpu-api", description: "The guide, with examples" },
  security: [{ key: [] }],
  tags: [
    { name: "Machines", description: "Rent, watch and stop a machine." },
    {
      name: "Checks",
      description: "Look at a transaction, signature, address or link before you trust it. Free.",
    },
    { name: "Private AI", description: "Works with any program that speaks OpenAI’s chat format." },
  ],
  paths: {
    "/api/gpu/v1/machines": {
      get: {
        operationId: "listMachines",
        tags: ["Machines"],
        summary: "Machines, live rates and programs. No key needed.",
        security: [],
        responses: { "200": ok("What can be rented now", ref("Offers")), ...refusals },
      },
    },
    "/api/gpu/v1/rentals": {
      get: {
        operationId: "listRentals",
        tags: ["Machines"],
        summary: "Every rental of this key, the latest first.",
        responses: {
          "200": ok("The rentals", {
            type: "object",
            required: ["rentals"],
            properties: { rentals: { type: "array", items: ref("Rental") } },
          }),
          ...refusals,
        },
      },
      post: {
        operationId: "rentMachine",
        tags: ["Machines"],
        summary: "Rent a machine with a program on it. This spends money.",
        description:
          "The price of the whole time is held, and only the minutes used are charged. Everything on the machine is deleted when it stops, so save the results first.",
        requestBody: { required: true, content: json(ref("Order")) },
        responses: { "201": ok("Ordered. Starting takes a few minutes.", ref("Rental")), ...refusals },
      },
    },
    "/api/gpu/v1/rentals/{id}": {
      get: {
        operationId: "getRental",
        tags: ["Machines"],
        summary: "How a rental is doing, and how to reach it once it runs.",
        parameters: [rentalId],
        responses: { "200": ok("The rental", ref("Rental")), ...refusals },
      },
    },
    "/api/gpu/v1/rentals/{id}/extend": {
      post: {
        operationId: "extendRental",
        tags: ["Machines"],
        summary: "Add time to a machine that runs. This spends money.",
        description: "At the rate of the rental. It counts for the day it is added on.",
        parameters: [rentalId],
        requestBody: {
          required: true,
          content: json({
            type: "object",
            required: ["minutes"],
            properties: { minutes: { type: "integer", description: "How many minutes to add." } },
          }),
        },
        responses: { "200": ok("The rental, with its new end", ref("Rental")), ...refusals },
      },
    },
    "/api/gpu/v1/disks": {
      get: {
        operationId: "listDisks",
        tags: ["Machines"],
        summary: "The kept disks this key may use.",
        responses: {
          "200": ok("The disks", {
            type: "object",
            required: ["allowed", "disks"],
            properties: {
              allowed: { type: "boolean", description: "Whether the key may use disks at all." },
              disks: { type: "array", items: ref("Disk") },
            },
          }),
          ...refusals,
        },
      },
    },
    "/api/gpu/v1/rentals/{id}/stop": {
      post: {
        operationId: "stopRental",
        tags: ["Machines"],
        summary: "Stop a rental for good.",
        description:
          "What is on the machine is deleted. What was held for unused minutes returns to the balance.",
        parameters: [rentalId],
        responses: {
          "202": ok("Stopping", {
            type: "object",
            required: ["id", "status"],
            properties: { id: { type: "string" }, status: ref("Status") },
          }),
          ...refusals,
        },
      },
    },
    "/api/check/v1/tx": check(
      "checkTransaction",
      "Check a transaction before it is signed. It is simulated, never sent.",
      "TransactionToCheck",
    ),
    "/api/check/v1/typed-data": check(
      "checkTypedData",
      "Check an EIP-712 signature request before it is signed.",
      "SignatureToCheck",
    ),
    "/api/check/v1/address": check("checkAddress", "Check an address before you pay it.", "AddressToCheck"),
    "/api/check/v1/domain": check("checkLink", "Check a website before you open it.", "LinkToCheck"),
    "/api/check/v1/token": lookup(
      "checkToken",
      "Check a token before you buy it. A purchase and a sale are simulated, never sent.",
      "TokenReport",
    ),
    "/api/check/v1/permissions": lookup(
      "listPermissions",
      "Every address that may still take tokens out of a wallet, the dangerous ones first.",
      "PermissionReport",
    ),
    "/api/ai/v1/models": {
      get: {
        operationId: "listModels",
        tags: ["Private AI"],
        summary: "The models and what a token costs. No key needed.",
        security: [],
        responses: {
          "200": ok("The models", {
            type: "object",
            required: ["object", "open", "data"],
            properties: {
              object: { const: "list" },
              open: { type: "boolean", description: "Whether questions are answered right now." },
              data: { type: "array", items: ref("Model") },
            },
          }),
        },
      },
    },
    "/api/ai/v1/chat/completions": {
      post: {
        operationId: "createChatCompletion",
        tags: ["Private AI"],
        summary: "Ask a model, in OpenAI’s chat format. This spends money.",
        requestBody: { required: true, content: json(ref("ChatRequest")) },
        responses: {
          "200": {
            description: "The answer, as one object or as a stream of events when `stream` is true.",
            content: { ...json({ type: "object" }), "text/event-stream": { schema: { type: "string" } } },
          },
          ...aiRefusals,
        },
      },
    },
  },
  components: {
    securitySchemes: {
      key: {
        type: "http",
        scheme: "bearer",
        description:
          "A key that starts with ndr_, made at https://noderune.com/app#keys. Renting and kept disks each need a key that may do that.",
      },
    },
    schemas: {
      Status: {
        type: "string",
        enum: ["queued", "launching", "running", "stopping", "stopped", "failed"],
      },
      Order: {
        type: "object",
        required: ["machine", "program", "minutes"],
        properties: {
          machine: text("The id of a machine from the list."),
          program: text("The id of a program from the list. run-script runs your own Python file."),
          minutes: {
            type: "integer",
            minimum: 10,
            description: "How long at most. maxMinutes in the list says the longest.",
          },
          sshPublicKey: text("To log in over SSH. Needed unless the program opens in the browser."),
          stopWhenIdleMinutes: {
            type: "integer",
            minimum: 10,
            maximum: 1440,
            description: "Stop by itself after the GPU did nothing for this long.",
          },
          disk: text("The id of a kept disk. It opens at /workspace and stays when the machine stops."),
        },
      },
      Rental: {
        type: "object",
        required: ["id", "status", "machine", "program", "minutes", "ssh", "url"],
        properties: {
          id: { type: "string" },
          status: ref("Status"),
          machine: { type: "string" },
          program: { type: "string" },
          minutes: { type: "integer" },
          disk: maybe("The kept disk it uses, if any."),
          pricePerHourUsd: usd("The rate of this rental."),
          heldUsd: usd("Set aside for the whole time."),
          chargedUsd: { type: ["string", "null"], description: "What it cost, once that is known." },
          startedAt: maybe("When it began to run."),
          endsAt: maybe("When it stops by itself."),
          stopReason: maybe("Why it stopped."),
          ssh: maybe("The command to log in, once it runs."),
          url: maybe("Opens the program. Whoever has it can use the machine, so treat it like a password."),
          howToRunAScript: {
            type: "array",
            items: { type: "string" },
            description: "The steps to send and start a script. Only with run-script.",
          },
        },
      },
      Offers: {
        type: "object",
        required: ["open", "maxMinutes", "machines", "programs"],
        properties: {
          open: { type: "boolean", description: "Whether renting is open right now." },
          maxMinutes: { type: "integer" },
          machines: {
            type: "array",
            items: {
              type: "object",
              required: ["id", "kind", "name", "memoryGb", "pricePerHourUsd", "availability"],
              properties: {
                id: { type: "string" },
                kind: { enum: ["gpu", "cpu"] },
                name: { type: "string" },
                memoryGb: {
                  type: "number",
                  description: "Memory of the GPU, or of the computer without one.",
                },
                pricePerHourUsd: usd("The rate now. It is billed by the minute."),
                availability: { enum: ["high", "medium", "low", "none", "unknown"] },
              },
            },
          },
          programs: {
            type: "array",
            items: {
              type: "object",
              required: ["id", "kind", "label", "about", "opensInBrowser", "minMemoryGb"],
              properties: {
                id: { type: "string" },
                kind: { enum: ["gpu", "cpu"] },
                label: { type: "string" },
                about: { type: ["string", "null"] },
                opensInBrowser: { type: "boolean", description: "If not, the order needs sshPublicKey." },
                minMemoryGb: { type: ["number", "null"] },
              },
            },
          },
        },
      },
      Disk: {
        type: "object",
        required: ["id", "name", "sizeGb", "status", "paidUntil", "inUse"],
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          sizeGb: { type: "integer" },
          status: { type: "string" },
          paidUntil: maybe("It is paid day by day from the balance."),
          inUse: { type: "boolean", description: "Whether a machine has it right now." },
        },
      },
      TransactionToCheck: {
        type: "object",
        additionalProperties: false,
        required: ["from"],
        properties: {
          from: text("The wallet that would sign."),
          to: text("The address it goes to."),
          value: text("ETH to send, in wei, as a decimal string."),
          data: text("The calldata, as 0x hex."),
          authorizationList: {
            type: "array",
            maxItems: 8,
            items: { type: "object" },
            description: "EIP-7702 authorizations: chainId, address and nonce.",
          },
          counterparties,
        },
      },
      SignatureToCheck: {
        type: "object",
        additionalProperties: false,
        required: ["signer", "typedData"],
        properties: {
          signer: text("The wallet that would sign."),
          typedData: {
            type: "object",
            required: ["domain", "types", "primaryType", "message"],
            description: "The whole request, as the wallet gets it.",
          },
          counterparties,
        },
      },
      AddressToCheck: {
        type: "object",
        additionalProperties: false,
        required: ["address"],
        properties: { address: text("The address."), counterparties },
      },
      LinkToCheck: {
        type: "object",
        additionalProperties: false,
        required: ["url"],
        properties: { url: text("The link or the name of the site.") },
      },
      OneAddress: {
        type: "object",
        additionalProperties: false,
        required: ["address"],
        properties: { address: text("The token, or the wallet.") },
      },
      TokenReport: {
        description: "The verdict, and what it is based on.",
        allOf: [ref("Verdict")],
        type: "object",
        properties: {
          address: { type: "string" },
          symbol: { type: ["string", "null"], description: "What it calls itself, if that is plain text." },
          known: { type: "boolean", description: "True only for the real USDG, WETH and NODR." },
          market: {
            type: ["object", "null"],
            description: "The largest Uniswap market. Null: none was found, so no sale was tested.",
            properties: {
              name: { type: "string" },
              address: { type: "string" },
              ownCode: {
                type: ["boolean", "null"],
                description:
                  "True: the market runs code of its own. `trade` says if we could test it. Null: unknown.",
              },
            },
          },
          sale: {
            type: ["object", "null"],
            description: "The simulated trade. Null: it could not be tried, which is not a pass.",
            properties: {
              canSell: { type: "boolean" },
              lostOnBuy: { type: "integer", description: "In hundredths of a percent. 500 is 5%." },
              lostOnSale: { type: "integer", description: "In hundredths of a percent." },
              holdersTried: { type: "integer" },
              holdersCanSell: { type: "integer" },
            },
          },
          trade: {
            type: ["object", "null"],
            description:
              "A simulated buy and sale through its Uniswap v4 market. Null: not tried there, or not possible.",
            properties: {
              canSell: { type: "boolean" },
              lost: {
                type: "integer",
                description: "What both together cost, all fees included, in hundredths of a percent.",
              },
            },
          },
          lastSale: { type: ["integer", "null"], description: "Unix time of the last real sale we saw." },
          recentRead: {
            type: "boolean",
            description: "False: the newest transfers could not be read, so lastSale says nothing.",
          },
          owner: { type: ["string", "null"] },
          powers: { type: "array", items: { type: "string" }, description: "What its code lets someone do." },
          codeCanChange: { type: "boolean" },
        },
      },
      PermissionReport: {
        type: "object",
        required: ["address", "permissions", "complete"],
        properties: {
          address: { type: "string" },
          complete: {
            type: "boolean",
            description: "False: something could not be read, so the list can be too short.",
          },
          permissions: {
            type: "array",
            items: {
              type: "object",
              properties: {
                token: { type: "string" },
                symbol: { type: ["string", "null"] },
                decimals: { type: ["integer", "null"] },
                balance: {
                  type: "string",
                  description: "What the wallet holds, in the token’s smallest unit.",
                },
                allowance: { type: ["string", "null"], description: "Null: no limit." },
                atRisk: { type: "string", description: "What could be taken right now." },
                spender: { type: "string" },
                spenderKind: { type: "string", description: "contract, wallet or delegated." },
                listed: { type: ["string", "null"], description: "Why the threat list has the spender." },
                level: { type: "string", description: "danger, open or limited." },
                takeBack: {
                  type: "object",
                  description: "The transaction that ends it, for the owner of the wallet to agree to.",
                  properties: { to: { type: "string" }, value: { type: "string" }, data: { type: "string" } },
                },
              },
            },
          },
          tokensRead: { type: "integer" },
          tokensHeld: { type: "integer" },
          tokensLeftOut: { type: "integer", description: "Rare tokens we did not look at." },
          tokensUnread: { type: "integer", description: "Tokens that gave no usable answer." },
          since: {
            type: ["integer", "null"],
            description:
              "Unix time. Older permissions show only if the app is a common one. Null: all of them.",
          },
        },
      },
      Verdict: {
        type: "object",
        required: ["verdict", "findings"],
        properties: {
          verdict: {
            enum: ["ALLOW", "WARN", "BLOCK"],
            description:
              "ALLOW means no rule found a problem, not a promise that it is safe. When a check can’t run, the answer is BLOCK.",
          },
          findings: {
            type: "array",
            items: {
              type: "object",
              required: ["code", "severity", "message"],
              properties: {
                code: { type: "string" },
                severity: { type: "string", description: "block, warn or info." },
                message: text("The reason in words."),
              },
            },
          },
        },
      },
      CheckRefusal: {
        type: "object",
        required: ["error", "message"],
        properties: {
          error: {
            enum: [
              "missing_key",
              "rate_limited",
              "security_unavailable",
              "invalid_request",
              "invalid_domain",
              "invalid_typed_data",
              "busy",
              "permissions_unavailable",
              "token_unavailable",
              "not_a_token",
            ],
          },
          message: text("The same in words."),
          fields: { type: "array", items: { type: "string" } },
          reason: text("What can’t be read in the request."),
        },
      },
      Refusal: {
        type: "object",
        required: ["error"],
        properties: {
          error: {
            type: "string",
            description: Object.entries(REFUSALS)
              .map(([name, why]) => `- \`${name}\`: ${why}`)
              .join("\n"),
            examples: Object.keys(REFUSALS),
          },
          message: text("The same in words. They can change, so build on error."),
          fields: { type: "array", items: { type: "string" } },
          neededUsd: usd("What the whole time costs."),
          availableUsd: usd("What is there to spend."),
        },
      },
      Model: {
        type: "object",
        required: ["id", "name", "context_length", "max_output_length", "pricing"],
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          description: { type: "string" },
          context_length: { type: "integer" },
          max_output_length: { type: "integer" },
          pricing: {
            type: "object",
            description: "US dollars for one token.",
            properties: {
              prompt: { type: "string" },
              completion: { type: "string" },
              input_cache_read: { type: "string" },
            },
          },
        },
      },
      ChatRequest: {
        type: "object",
        required: ["model", "messages"],
        properties: {
          model: text("The id of a model from the list."),
          messages: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              required: ["role"],
              properties: { role: { type: "string" }, content: { type: ["string", "array", "null"] } },
            },
            description: "Text only. Pictures are not supported.",
          },
          max_tokens: { type: ["integer", "null"], description: "The longest answer." },
          temperature: { type: ["number", "null"], minimum: 0, maximum: 2 },
          tools: { type: ["array", "null"], items: { type: "object" } },
          stream: { type: ["boolean", "null"] },
        },
      },
      AiRefusal: {
        type: "object",
        required: ["error"],
        properties: {
          error: {
            type: "object",
            required: ["message", "code"],
            properties: { message: { type: "string" }, type: { type: "string" }, code: { type: "string" } },
          },
        },
      },
    },
  },
};
