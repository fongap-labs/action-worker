import { CliError, handleError, isMain } from "./runtime-command.ts";

function requiredEnvironmentValue(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name];
  if (!value) {
    throw new CliError(`Missing ${name} for task publication PR description.`, 65);
  }
  return value;
}

export function taskPublicationPrDescription(environment: NodeJS.ProcessEnv = process.env): string {
  const sourceIsPrivate = environment.TASK_SOURCE_PRIVATE;
  if (sourceIsPrivate !== "true" && sourceIsPrivate !== "false") {
    throw new CliError("Task publication source visibility is invalid.", 65);
  }

  const serverUrl = requiredEnvironmentValue(environment, "GITHUB_SERVER_URL").replace(/\/+$/, "");
  const repository = requiredEnvironmentValue(environment, "GITHUB_REPOSITORY");
  const runId = requiredEnvironmentValue(environment, "GITHUB_RUN_ID");
  const runUrl = `${serverUrl}/${repository}/actions/runs/${runId}`;

  if (sourceIsPrivate === "true") {
    return `由已批准的私有源自动发布任务输出。\n\n运行记录：${runUrl}`;
  }

  const sourceRepository = requiredEnvironmentValue(environment, "SOURCE_REPOSITORY");
  const project = requiredEnvironmentValue(environment, "PROJECT");
  return `由公开仓库 ${sourceRepository} 的 ${project} 项目自动发布任务输出。\n\n运行记录：${runUrl}`;
}

if (isMain(import.meta.url)) {
  try {
    process.stdout.write(`${taskPublicationPrDescription()}\n`);
  } catch (error) {
    handleError(error);
  }
}
