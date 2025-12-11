import { Octokit } from "@octokit/rest";
import fs from "fs";
import path from "path";
import fetch from "node-fetch";

// Load env
const {
  GITHUB_TOKEN,
  REPO_OWNER,
  REPO_NAME,
  CLIENT_CONFIG_PATH
} = process.env;

if (!GITHUB_TOKEN || !REPO_OWNER || !REPO_NAME || !CLIENT_CONFIG_PATH) {
  console.error("Missing required env vars");
  process.exit(1);
}

const octokit = new Octokit({ auth: GITHUB_TOKEN });

async function run() {
  console.log(`Using client config: ${CLIENT_CONFIG_PATH}`);

  const configRaw = fs.readFileSync(path.join(process.cwd(), CLIENT_CONFIG_PATH), "utf8");
  const client = JSON.parse(configRaw);

  const repo = `${REPO_OWNER}/${REPO_NAME}`;
  console.log(`Repo: ${repo}`);

  // 1. Create labels if they don't exist
  await ensureLabels(client);

  // 2. Create project (classic) or issue-based project (v2)
  const projectUrl = await ensureProjectBoard(client);

  // 3. Create issues from tasks
  const issueUrls = await createTaskIssues(client, projectUrl);

  // 4. Generate folder structure & template docs
  await createClientFoldersAndFiles(client);

  // 5. Send notification (Slack/Discord) if configured
  await sendNotifications(client, { projectUrl, issueUrls });

  console.log("Onboarding workflow completed.");
}

async function ensureLabels(client) {
  const defaultLabels = new Set(["onboarding", "high-priority", "creatives", "strategy", "client-assets"]);

  // Add labels from tasks
  (client.tasks || []).forEach(task => {
    (task.labels || []).forEach(l => defaultLabels.add(l));
  });

  const labelsToEnsure = Array.from(defaultLabels);

  console.log("Ensuring labels:", labelsToEnsure);

  for (const name of labelsToEnsure) {
    try {
      await octokit.issues.getLabel({
        owner: REPO_OWNER,
        repo: REPO_NAME,
        name
      });
      console.log(`Label exists: ${name}`);
    } catch (err) {
      console.log(`Creating label: ${name}`);
      await octokit.issues.createLabel({
        owner: REPO_OWNER,
        repo: REPO_NAME,
        name,
        color: "cccccc"
      });
    }
  }
}

async function ensureProjectBoard(client) {
  const projectName = `[Onboarding] ${client.name} (${client.clientId})`;
  console.log(`Ensuring project board: ${projectName}`);

  // NOTE: This uses classic projects; you can switch to v2 if you want.
  const { data: projects } = await octokit.projects.listForRepo({
    owner: REPO_OWNER,
    repo: REPO_NAME
  });

  let project = projects.find(p => p.name === projectName);

  if (!project) {
    project = (
      await octokit.projects.createForRepo({
        owner: REPO_OWNER,
        repo: REPO_NAME,
        name: projectName,
        body: `Onboarding project for ${client.name}`
      })
    ).data;

    // Create default columns
    const columns = ["Backlog", "In Progress", "Review", "Done"];
    for (const col of columns) {
      await octokit.projects.createColumn({
        project_id: project.id,
        name: col
      });
    }
  }

  console.log(`Project URL: ${project.html_url}`);
  return project.html_url;
}

function computeDueDate(startDate, offsetDays) {
  const start = new Date(startDate);
  start.setDate(start.getDate() + offsetDays);
  return start.toISOString().split("T")[0];
}

async function createTaskIssues(client, projectUrl) {
  const startDate = client.onboarding?.startDate || new Date().toISOString().split("T")[0];
  const issueUrls = [];

  for (const task of client.tasks || []) {
    const dueDate =
      typeof task.dueOffsetDays === "number"
        ? computeDueDate(startDate, task.dueOffsetDays)
        : null;

    let body = `### Task: ${task.title}\n\n`;
    body += `Client: **${client.name}**\n\n`;
    if (projectUrl) body += `Project board: ${projectUrl}\n\n`;
    if (dueDate) body += `**Due date:** ${dueDate}\n\n`;

    if (task.checklist && task.checklist.length > 0) {
      body += "#### Checklist\n";
      task.checklist.forEach(item => {
        body += `- [ ] ${item}\n`;
      });
      body += "\n";
    }

    const labels = task.labels || ["onboarding"];

    const issue = (
      await octokit.issues.create({
        owner: REPO_OWNER,
        repo: REPO_NAME,
        title: `[${client.clientId}] ${task.title}`,
        body,
        assignee: task.assignee || client.owner?.github,
        labels
      })
    ).data;

    console.log(`Created issue: ${issue.html_url}`);
    issueUrls.push(issue.html_url);
  }

  return issueUrls;
}

async function createClientFoldersAndFiles(client) {
  const basePath = `clients/${client.clientId}`;
  // Very basic example; you can expand heavily.
  const files = [
    {
      path: `${basePath}/README.md`,
      content: `# ${client.name}\n\n- ID: \`${client.clientId}\`\n- Tier: \`${client.onboarding?.tier}\`\n- Start date: \`${client.onboarding?.startDate}\`\n\n## Services\n\n${(client.services || []).map(s => `- ${s}`).join("\n")}\n`
    },
    {
      path: `${basePath}/strategy/offer.md`,
      content: `# Offer & Funnel\n\nDescribe the core offer, funnel steps, and guarantees here.\n`
    },
    {
      path: `${basePath}/ads/creatives-plan.md`,
      content: `# Creative Angles\n\nDocument hooks, angles, and messaging for ${client.name}.\n`
    }
  ];

  for (const file of files) {
    await createOrUpdateFile(file.path, file.content);
  }
}

async function createOrUpdateFile(filePath, content) {
  const message = `Onboarding: create ${filePath}`;
  const encoded = Buffer.from(content, "utf8").toString("base64");

  try {
    // Check if file exists
    const { data } = await octokit.repos.getContent({
      owner: REPO_OWNER,
      repo: REPO_NAME,
      path: filePath
    });

    // Update existing
    await octokit.repos.createOrUpdateFileContents({
      owner: REPO_OWNER,
      repo: REPO_NAME,
      path: filePath,
      message,
      content: encoded,
      sha: data.sha
    });

    console.log(`Updated file: ${filePath}`);
  } catch (err) {
    // Create new
    await octokit.repos.createOrUpdateFileContents({
      owner: REPO_OWNER,
      repo: REPO_NAME,
      path: filePath,
      message,
      content: encoded
    });
    console.log(`Created file: ${filePath}`);
  }
}

async function sendNotifications(client, { projectUrl, issueUrls }) {
  const text = [
    `New client onboarding started: *${client.name}* (\`${client.clientId}\`)`,
    "",
    projectUrl ? `Project board: ${projectUrl}` : null,
    issueUrls.length ? `Issues:\n${issueUrls.map(u => `• ${u}`).join("\n")}` : null
  ]
    .filter(Boolean)
    .join("\n");

  if (client.notifications?.slackWebhook) {
    console.log("Sending Slack notification...");
    await fetch(client.notifications.slackWebhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text })
    });
  }

  if (client.notifications?.discordWebhook) {
    console.log("Sending Discord notification...");
    await fetch(client.notifications.discordWebhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: text })
    });
  }
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
