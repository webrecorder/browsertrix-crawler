import child_process, {
  ChildProcessWithoutNullStreams,
  spawn,
} from "child_process";
import { ErrorWithStatus } from "./utils";

let proc: ChildProcessWithoutNullStreams | null = null;

const DOCKER_HOST_NAME = process.env.DOCKER_HOST_NAME || "host.docker.internal";

beforeAll(() => {
  proc = spawn("../../node_modules/.bin/http-server", ["-p", "31503"], {
    cwd: "./tests/fixtures/",
  });
});

afterAll(() => {
  if (proc) {
    proc.kill();
  }
});

test("test robots.txt is fetched and cached", async () => {
  const res = child_process.execSync(
    "docker run -v $PWD/test-crawls:/crawls webrecorder/browsertrix-crawler crawl --url https://specs.webrecorder.net/ --url https://webrecorder.net/ --scopeType page --useRobots --logging debug",
  );

  const log = res.toString();

  // robots.txt not found
  expect(
    log.indexOf(
      '"logLevel":"debug","context":"robots","message":"Fetching robots.txt","details":{"url":"https://specs.webrecorder.net/robots.txt"}}',
    ) > 0,
  ).toBe(true);

  expect(
    log.indexOf(
      '"logLevel":"debug","context":"robots","message":"Robots.txt invalid, storing empty value","details":{"url":"https://specs.webrecorder.net/robots.txt","status":404}}',
    ) > 0,
  ).toBe(true);

  // robots.txt found and cached
  expect(
    log.indexOf(
      '"logLevel":"debug","context":"robots","message":"Fetching robots.txt","details":{"url":"https://webrecorder.net/robots.txt"}}',
    ) > 0,
  ).toBe(true);

  expect(
    log.indexOf(
      '"logLevel":"debug","context":"robots","message":"Caching robots.txt body","details":{"url":"https://webrecorder.net/robots.txt"}}',
    ) > 0,
  ).toBe(true);
});

test("test robots.txt blocking seed, exit with code 2", async () => {
  let status = 0;
  try {
    child_process.execSync(
      `docker run -v $PWD/test-crawls:/crawls webrecorder/browsertrix-crawler crawl --url http://${DOCKER_HOST_NAME}:31503/urlSeedFile.txt --useRobots.txt`,
    );
  } catch (e) {
    status = (e as ErrorWithStatus).status;
  }

  expect(status).toBe(2);
});
