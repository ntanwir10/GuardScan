import { Reporter, ReviewResult, Finding } from "../../src/utils/reporter";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import {
  resolveMavenVersionInvocation,
  resolveProcessInvocation,
  runProcess,
  sanitizeChildEnvironment,
} from "../../src/utils/process-runner";
import {
  TelemetryClient,
  TelemetryDeliveryError,
  TelemetryRequest,
} from "../../src/utils/telemetry-client";

import { describe, it, beforeEach, afterEach, expect } from "@jest/globals";

jest.mock("../../src/utils/chart-generator", () => ({
  chartGenerator: {
    generateSeverityChart: jest.fn(async () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff])),
    generateCategoryChart: jest.fn(async () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00])),
  },
}));

describe("Reporter", () => {
  let reporter: Reporter;
  let testDir: string;
  let mockResult: ReviewResult;

  beforeEach(() => {
    reporter = new Reporter();
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "reporter-test-"));

    mockResult = {
      summary: "Test summary",
      findings: [
        {
          severity: "critical",
          category: "Security",
          file: "test.js",
          line: 10,
          description: "Critical security issue",
          suggestion: "Fix it immediately",
        },
        {
          severity: "high",
          category: "Performance",
          file: "app.js",
          line: 25,
          description: "Performance bottleneck",
          suggestion: "Optimize this code",
        },
        {
          severity: "medium",
          category: "Code Quality",
          file: "utils.js",
          description: "Code smell detected",
        },
      ],
      recommendations: [
        "Fix critical issues first",
        "Review all security findings",
        "Add more tests",
      ],
      metadata: {
        timestamp: new Date().toISOString(),
        repoInfo: {
          repoId: "test-repo-id",
          name: "test-repo",
          path: "/test/path",
          isGit: true,
          branch: "main",
        },
        locStats: {
          totalLines: 1000,
          codeLines: 800,
          commentLines: 100,
          blankLines: 100,
          fileCount: 10,
          fileBreakdown: [],
          skippedFiles: [],
        },
        provider: "openai",
        model: "gpt-4",
        durationMs: 5000,
      },
    };
  });

  afterEach(() => {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  describe("generateMarkdown", () => {
    it("should generate valid markdown", () => {
      const markdown = reporter.generateMarkdown(mockResult);

      expect(markdown).toContain("# GuardScan Report");
      expect(markdown).toContain("## Overview");
      expect(markdown).toContain("## Code Statistics");
      expect(markdown).toContain("## Summary");
      expect(markdown).toContain("## Findings");
      expect(markdown).toContain("## Recommendations");
    });

    it("should include repository information", () => {
      const markdown = reporter.generateMarkdown(mockResult);

      expect(markdown).toContain("test-repo");
      expect(markdown).toContain("main");
    });

    it("should include LOC statistics", () => {
      const markdown = reporter.generateMarkdown(mockResult);

      expect(markdown).toContain("Total Lines");
      expect(markdown).toContain("800");
      expect(markdown).toContain("Files Analyzed");
      expect(markdown).toContain("10");
    });

    it("should group findings by severity", () => {
      const markdown = reporter.generateMarkdown(mockResult);

      expect(markdown).toContain("CRITICAL");
      expect(markdown).toContain("HIGH");
      expect(markdown).toContain("MEDIUM");
      expect(markdown).toContain("🔴");
      expect(markdown).toContain("🟠");
      expect(markdown).toContain("🟡");
    });

    it("should include finding details", () => {
      const markdown = reporter.generateMarkdown(mockResult);

      expect(markdown).toContain("Critical security issue");
      expect(markdown).toContain("test.js");
      expect(markdown).toContain("Line 10");
      expect(markdown).toContain("Fix it immediately");
    });

    it("should include recommendations", () => {
      const markdown = reporter.generateMarkdown(mockResult);

      expect(markdown).toContain("Fix critical issues first");
      expect(markdown).toContain("Review all security findings");
      expect(markdown).toContain("Add more tests");
    });

    it("should handle empty findings gracefully", () => {
      const emptyResult = { ...mockResult, findings: [] };
      const markdown = reporter.generateMarkdown(emptyResult);

      expect(markdown).toContain("No issues found");
    });

    it("should include provider and model information", () => {
      const markdown = reporter.generateMarkdown(mockResult);

      expect(markdown).toContain("openai");
      expect(markdown).toContain("gpt-4");
    });

    it("should include duration", () => {
      const markdown = reporter.generateMarkdown(mockResult);

      expect(markdown).toContain("5.00s");
    });
  });

  describe("How to check the fix", () => {
    const render = (category: string): string => reporter.generateMarkdown({
      ...mockResult,
      findings: [{severity: "high", category, file: "x.env", line: 1, description: "d", suggestion: "s"}],
    });

    it("is added for secrets and dependency vulnerabilities only", () => {
      expect(render("Secret Detection: AWS Access Key")).toContain("**How to check the fix:** Rotate the credential");
      expect(render("Secret in Git History: Private Key")).toContain("reviewed suppression");
      expect(render("Secret in Git History: Private Key")).not.toContain("confirm this finding is gone");
      expect(render("Dependency Vulnerability (npm)")).toContain("rerun `guardscan vuln`");
    });

    it("is absent where no scanner can supply a concrete check", () => {
      for (const category of ["Security", "Hardcoded Secrets", "License Compatibility", "Secret Detection"]) {
        expect(render(category)).not.toContain("How to check the fix");
      }
    });
  });

  describe("saveReport", () => {
    it("keeps explicit outside-root output usable when the supplied root does not exist", async () => {
      const output = path.join(testDir, "report.md");
      const missingRoot = path.join(testDir, "missing-root");

      await reporter.saveReport(mockResult, "markdown", output, "security", missingRoot);

      expect(fs.readFileSync(output, "utf8")).toContain("# GuardScan Report");
      expect(fs.existsSync(missingRoot)).toBe(false);
    });

    it("validates output inside a newly created repository root", async () => {
      const missingRoot = path.join(testDir, "missing-root");
      const output = path.join(missingRoot, "reports", "report.md");

      await reporter.saveReport(mockResult, "markdown", output, "security", missingRoot);

      expect(fs.readFileSync(output, "utf8")).toContain("# GuardScan Report");
    });

    it("checks canonical chart paths when the repository root is a filesystem alias", async () => {
      const repository = path.join(testDir, "repository");
      const alias = path.join(testDir, "repository-alias");
      const external = path.join(testDir, "external");
      fs.mkdirSync(repository);
      fs.mkdirSync(external);
      const linkType = process.platform === "win32" ? "junction" : "dir";
      fs.symlinkSync(repository, alias, linkType);
      fs.symlinkSync(external, path.join(repository, "images"), linkType);

      await expect(reporter.saveReport(mockResult, "html", path.join(repository, "report.html"), "security", alias))
        .rejects.toThrow(/symlink|outside/i);

      expect(fs.readdirSync(external)).toEqual([]);
    });

    it("rejects a symlinked HTML images directory without touching its target", async () => {
      const repository = path.join(testDir, "repository");
      const external = path.join(testDir, "external");
      fs.mkdirSync(repository);
      fs.mkdirSync(external);
      fs.writeFileSync(path.join(external, "severity-distribution.png"), "preserve severity");
      fs.writeFileSync(path.join(external, "category-distribution.png"), "preserve category");
      fs.symlinkSync(external, path.join(repository, "images"), process.platform === "win32" ? "junction" : "dir");

      await expect(reporter.saveReport(mockResult, "html", path.join(repository, "report.html"), "security", repository))
        .rejects.toThrow(/symlink|outside/i);

      expect(fs.readFileSync(path.join(external, "severity-distribution.png"), "utf8")).toBe("preserve severity");
      expect(fs.readFileSync(path.join(external, "category-distribution.png"), "utf8")).toBe("preserve category");
      expect(fs.existsSync(path.join(repository, "report.html"))).toBe(false);
    });

    it("validates the HTML output parent before creating any chart files", async () => {
      const repository = path.join(testDir, "repository");
      const external = path.join(testDir, "external");
      fs.mkdirSync(repository);
      fs.mkdirSync(external);
      const outputDirectory = path.join(repository, "output");
      fs.symlinkSync(external, outputDirectory, process.platform === "win32" ? "junction" : "dir");

      await expect(reporter.saveReport(mockResult, "html", path.join(outputDirectory, "report.html"), "security", repository))
        .rejects.toThrow(/symlink|outside/i);

      expect(fs.existsSync(path.join(external, "images"))).toBe(false);
      expect(fs.existsSync(path.join(external, "report.html"))).toBe(false);
    });

    it("atomically replaces linked chart files and preserves PNG bytes and external targets", async () => {
      const repository = path.join(testDir, "repository");
      const images = path.join(repository, "images");
      fs.mkdirSync(images, {recursive: true});
      for (const name of ["severity-distribution.png", "category-distribution.png"]) {
        const external = path.join(testDir, name);
        const output = path.join(images, name);
        fs.writeFileSync(external, "preserve external");
        if (process.platform === "win32") {fs.linkSync(external, output);}
        else {fs.symlinkSync(external, output);}
      }

      await reporter.saveReport(mockResult, "html", path.join(repository, "report.html"), "security", repository);

      expect(fs.readFileSync(path.join(images, "severity-distribution.png")))
        .toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff]));
      expect(fs.readFileSync(path.join(images, "category-distribution.png")))
        .toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
      for (const name of ["severity-distribution.png", "category-distribution.png"]) {
        expect(fs.lstatSync(path.join(images, name)).isSymbolicLink()).toBe(false);
        expect(fs.readFileSync(path.join(testDir, name), "utf8")).toBe("preserve external");
      }
    });

    it("should save markdown report to file", async () => {
      const outputPath = path.join(testDir, "report.md");
      const savedPath = await reporter.saveReport(mockResult, "markdown", outputPath);

      expect(savedPath).toBe(outputPath);
      expect(fs.existsSync(outputPath)).toBe(true);

      const content = fs.readFileSync(outputPath, "utf-8");
      expect(content).toContain("# GuardScan Report");
    });

    it("should generate default filename if not specified", async () => {
      const originalCwd = process.cwd();
      process.chdir(testDir);

      const savedPath = await reporter.saveReport(mockResult, "markdown");

      expect(savedPath).toMatch(/code-review-.*\.md/);
      expect(fs.existsSync(savedPath)).toBe(true);

      process.chdir(originalCwd);
    });

    it("should handle markdown format", async () => {
      const outputPath = path.join(testDir, "report.md");
      await reporter.saveReport(mockResult, "markdown", outputPath);

      const content = fs.readFileSync(outputPath, "utf-8");
      expect(content).toContain("# GuardScan Report");
    });

    it("should save resolved HTML content to file", async () => {
      const outputPath = path.join(testDir, "report.html");
      const htmlResult = {
        ...mockResult,
        findings: [],
        metadata: {
          ...mockResult.metadata,
          provider: "static-analysis",
        },
      };

      const savedPath = await reporter.saveReport(htmlResult, "html", outputPath);

      expect(savedPath).toBe(outputPath);
      const content = fs.readFileSync(outputPath, "utf-8");
      expect(content).toContain("<!DOCTYPE html>");
      expect(content).toContain("AI Review Not Configured");
      expect(content).not.toContain("[object Promise]");
      expect(content).not.toContain("Upgrade to Pro");
    });

    (process.platform === "win32" ? it.skip : it)(
      "atomically replaces a report symlink without overwriting its target",
      async () => {
        const external = path.join(testDir, "external.md");
        const outputPath = path.join(testDir, "report.md");
        fs.writeFileSync(external, "preserve me");
        fs.symlinkSync(external, outputPath);

        const savedPath = await reporter.saveReport(
          mockResult,
          "markdown",
          outputPath,
          "security",
          testDir
        );

        expect(savedPath).toBe(outputPath);
        expect(fs.lstatSync(outputPath).isSymbolicLink()).toBe(false);
        expect(fs.readFileSync(outputPath, "utf8")).toContain("# GuardScan Report");
        expect(fs.readFileSync(external, "utf8")).toBe("preserve me");
      }
    );

    (process.platform === "win32" ? it.skip : it)(
      "rejects report paths through repository symlink directories",
      async () => {
        const external = fs.mkdtempSync(path.join(os.tmpdir(), "reporter-target-"));
        const linkedDirectory = path.join(testDir, "reports");
        fs.symlinkSync(external, linkedDirectory);

        try {
          await expect(reporter.saveReport(
            mockResult,
            "markdown",
            path.join(linkedDirectory, "report.md"),
            "security",
            testDir
          )).rejects.toThrow(/symlink/i);
          expect(fs.existsSync(path.join(external, "report.md"))).toBe(false);
        } finally {
          fs.rmSync(external, {recursive: true, force: true});
        }
      }
    );
  });

  describe("groupFindingsBySeverity", () => {
    it("should group findings correctly", () => {
      const grouped = (reporter as any).groupFindingsBySeverity(
        mockResult.findings
      );

      expect(grouped.critical).toHaveLength(1);
      expect(grouped.high).toHaveLength(1);
      expect(grouped.medium).toHaveLength(1);
      expect(grouped.low).toHaveLength(0);
    });

    it("should handle empty findings", () => {
      const grouped = (reporter as any).groupFindingsBySeverity([]);

      expect(grouped.critical).toEqual([]);
      expect(grouped.high).toEqual([]);
      expect(grouped.medium).toEqual([]);
      expect(grouped.low).toEqual([]);
    });
  });

  describe("getSeverityIcon", () => {
    it("should return correct icons", () => {
      expect((reporter as any).getSeverityIcon("critical")).toBe("🔴");
      expect((reporter as any).getSeverityIcon("high")).toBe("🟠");
      expect((reporter as any).getSeverityIcon("medium")).toBe("🟡");
      expect((reporter as any).getSeverityIcon("low")).toBe("🔵");
      expect((reporter as any).getSeverityIcon("info")).toBe("⚪");
    });
  });

  describe("calculateSeveritySummary", () => {
    it("should calculate severity counts correctly", () => {
      const summary = (reporter as any).calculateSeveritySummary(
        mockResult.findings
      );

      expect(summary.critical).toBe(1);
      expect(summary.high).toBe(1);
      expect(summary.medium).toBe(1);
      expect(summary.low).toBe(0);
      expect(summary.info).toBe(0);
    });
  });

  describe("calculateCategoryDistribution", () => {
    it("should calculate category distribution", () => {
      const distribution = (reporter as any).calculateCategoryDistribution(
        mockResult.findings
      );

      expect(distribution["Security"]).toBe(1);
      expect(distribution["Performance"]).toBe(1);
      expect(distribution["Code Quality"]).toBe(1);
    });

    it("should handle multiple findings in same category", () => {
      const findings: Finding[] = [
        {
          severity: "high",
          category: "Security",
          file: "test1.js",
          description: "Issue 1",
        },
        {
          severity: "high",
          category: "Security",
          file: "test2.js",
          description: "Issue 2",
        },
        {
          severity: "medium",
          category: "Security",
          file: "test3.js",
          description: "Issue 3",
        },
      ];

      const distribution = (reporter as any).calculateCategoryDistribution(
        findings
      );

      expect(distribution["Security"]).toBe(3);
    });
  });
});

describe("sanitizeChildEnvironment", () => {
  it("blocks runtime-injection variables from child processes", () => {
    const sanitized = sanitizeChildEnvironment(
      {
        SAFE_VALUE: "preserved",
        LD_LIBRARY_PATH: "/tmp/injected",
        LD_AUDIT: "audit.so",
        DYLD_FRAMEWORK_PATH: "/tmp/frameworks",
        DYLD_FALLBACK_LIBRARY_PATH: "/tmp/libraries",
        NODE_EXTRA_CA_CERTS: "/tmp/ca.pem",
        NODE_REPL_EXTERNAL_MODULE: "/tmp/module.js",
      },
      "/tmp/isolated-home"
    );

    expect(sanitized.SAFE_VALUE).toBe("preserved");
    expect(sanitized.LD_LIBRARY_PATH).toBeUndefined();
    expect(sanitized.LD_AUDIT).toBeUndefined();
    expect(sanitized.DYLD_FRAMEWORK_PATH).toBeUndefined();
    expect(sanitized.DYLD_FALLBACK_LIBRARY_PATH).toBeUndefined();
    expect(sanitized.NODE_EXTRA_CA_CERTS).toBeUndefined();
    expect(sanitized.NODE_REPL_EXTERNAL_MODULE).toBeUndefined();
  });
});

describe("runProcess", () => {
  it("returns a non-zero status when the child is terminated by a signal", () => {
    const result = runProcess(process.execPath, [
      "-e",
      "process.kill(process.pid, 'SIGTERM')",
    ]);

    expect(result.status).not.toBe(0);
  });
});

describe("isolated tool discovery", () => {
  it("runs Windows npm shims through their Node entry points without a shell", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "guardscan-npm-shim-"));
    try {
      const bin = path.join(directory, "node_modules", "npm", "bin");
      fs.mkdirSync(bin, {recursive: true});
      for (const command of ["npm", "npx"]) {
        fs.writeFileSync(path.join(directory, `${command}.cmd`), "@echo off\r\n");
        fs.writeFileSync(path.join(bin, `${command}-cli.js`), "");
        const args = ["test", "path & echo unsafe"];
        expect(resolveProcessInvocation(command, args, {Path: directory}, "win32")).toEqual({
          command: "node",
          args: [path.join(bin, `${command}-cli.js`), ...args],
        });
      }
    } finally {
      fs.rmSync(directory, {recursive: true, force: true});
    }
  });

  it("checks Maven through cmd.exe on Windows without resolving an untrusted command", () => {
    expect(resolveMavenVersionInvocation({ComSpec: "C:\\Windows\\System32\\cmd.exe"}, "win32")).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", "mvn.cmd", "--version"],
    });
  });

  it("preserves the rustup toolchain home only for Cargo execution", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "guardscan-rustup-home-"));
    try {
      fs.mkdirSync(path.join(home, ".rustup"));
      const environment = {HOME: home, PATH: "/usr/bin"};
      const cargo = sanitizeChildEnvironment(environment, "/isolated", "cargo");
      expect(cargo.HOME).toBe("/isolated");
      expect(cargo.RUSTUP_HOME).toBe(path.join(home, ".rustup"));
      expect(cargo.CARGO_HOME).toBeUndefined();
      expect(sanitizeChildEnvironment(environment, "/isolated", "npm").RUSTUP_HOME).toBeUndefined();
    } finally {
      fs.rmSync(home, {recursive: true, force: true});
    }
  });

  it("preserves an existing default Go module cache for Go tooling", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "guardscan-go-home-"));
    try {
      const moduleCache = path.join(home, "go", "pkg", "mod");
      fs.mkdirSync(moduleCache, {recursive: true});
      const environment = {HOME: home, PATH: "/usr/bin"};

      for (const command of ["go", "golangci-lint"]) {
        const sanitized = sanitizeChildEnvironment(environment, "/isolated", command);
        expect(sanitized.HOME).toBe("/isolated");
        expect(sanitized.GOMODCACHE).toBe(moduleCache);
      }
      expect(sanitizeChildEnvironment(environment, "/isolated", "npm").GOMODCACHE).toBeUndefined();
    } finally {
      fs.rmSync(home, {recursive: true, force: true});
    }
  });
});

describe("TelemetryClient endpoint validation", () => {
  it("defers invalid endpoint errors until telemetry delivery", async () => {
    let client: TelemetryClient | undefined;

    expect(() => {
      client = new TelemetryClient("not a URL");
    }).not.toThrow();

    const request: TelemetryRequest = {
      schemaVersion: "guardscan.telemetry.v1",
      batchId: "fixture-batch",
      sentAt: 1,
      cliVersion: "1.1.0",
      events: [],
    };
    await expect(client!.sendTelemetry(request)).rejects.toBeInstanceOf(
      TelemetryDeliveryError
    );
    await expect(client!.ping()).resolves.toBe(false);
  });

  it("does not retry unexpected local telemetry failures", async () => {
    const client = new TelemetryClient("https://example.test") as unknown as {
      sendTelemetry: TelemetryClient["sendTelemetry"];
      client: { post: () => Promise<never> };
    };
    client.client = {
      post: async () => { throw new Error("local fixture failure"); },
    };

    await expect(client.sendTelemetry({
      schemaVersion: "guardscan.telemetry.v1",
      batchId: "fixture-batch",
      sentAt: 1,
      cliVersion: "1.1.0",
      events: [],
    })).rejects.toMatchObject({
      message: "Telemetry delivery failed.",
      retryable: false,
    });
  });
});
