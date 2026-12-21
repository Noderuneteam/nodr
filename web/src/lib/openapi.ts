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
};

const text = (description: string) => ({ type: "string", description });
const maybe = (description: string) => ({ type: ["string", "null"], description });
const usd = (description: string) => ({ type: "string", description, examples: ["0.359905"] });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: object) => ({ "application/json": { schema } });
const ok = (description: string, schema: object) => ({ description, content: json(schema) });

const refused = { description: "Refused. `error` says why.", content: json(ref("Refusal")) };
const refusals = { "4XX": refused, "5XX": refused };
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
    version: "0.5.1",
    description:
      "Rent machines and ask the private AI with an API key. Both are paid from the balance of the key’s owner, never more in a day than the limit of the key.",
  },
  servers: [{ url: "https://noderune.com" }],
  externalDocs: { url: "https://noderune.com/docs/gpu-api", description: "The guide, with examples" },
  security: [{ key: [] }],
  tags: [
    { name: "Machines", description: "Rent, watch and stop a machine." },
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
          "A key that starts with ndr_, made at https://noderune.com/app#keys. Renting needs one that may also rent machines.",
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
