import { beforeEach, describe, expect, test, vi } from "vitest";
import { logger } from "@formbricks/logger";
import { drainDeletionCleanups } from "@/modules/deletion-cleanup/lib/drain";
import { enqueueResponsesDeletionCleanups } from "@/modules/deletion-cleanup/lib/enqueue";
import { collectResponseFileUrls, getSurveyUploadElementIds } from "@/modules/storage/utils";
import {
  deleteResponsesInTransaction,
  drainResponseDeletionCleanupsBestEffort,
  enqueueDeletedResponseCleanup,
} from "./delete-responses";

vi.mock("@formbricks/logger", () => ({
  logger: { error: vi.fn() },
}));
vi.mock("@/modules/deletion-cleanup/lib/enqueue", () => ({
  enqueueResponsesDeletionCleanups: vi.fn(),
}));
vi.mock("@/modules/deletion-cleanup/lib/drain", () => ({
  drainDeletionCleanups: vi.fn(),
}));
vi.mock("@/modules/storage/utils", () => ({
  getSurveyUploadElementIds: vi.fn(),
  collectResponseFileUrls: vi.fn(),
}));

const makeTx = (rows: { id: string; displayId: string | null; data: unknown; surveyId: string }[]) => ({
  response: {
    findMany: vi.fn().mockResolvedValue(rows),
    deleteMany: vi.fn().mockResolvedValue({ count: rows.length }),
  },
  survey: {
    findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
      where.id.in.map((id) => ({ id, blocks: [], questions: [] }))
    ),
  },
  display: { deleteMany: vi.fn() },
});

describe("deleteResponsesInTransaction", () => {
  test("deletes the matched rows and their displays, returning their files per survey", async () => {
    vi.mocked(getSurveyUploadElementIds).mockImplementation(() => ({
      fileUpload: new Set(["upload"]),
      signature: new Set(),
    }));
    vi.mocked(collectResponseFileUrls).mockImplementation((_data, _ids, surveyId) => [`file-of-${surveyId}`]);
    const tx = makeTx([
      { id: "r1", displayId: "d1", data: {}, surveyId: "s1" },
      { id: "r2", displayId: null, data: {}, surveyId: "s2" },
      { id: "r3", displayId: "d3", data: {}, surveyId: "s1" },
    ]);
    const where = { survey: { workspaceId: "clwsp" } };

    await expect(deleteResponsesInTransaction(tx as never, where)).resolves.toEqual({
      deleted: 3,
      deletedIds: ["r1", "r2", "r3"],
      bySurvey: [
        { surveyId: "s1", responseIds: ["r1", "r3"], fileUrls: ["file-of-s1", "file-of-s1"] },
        { surveyId: "s2", responseIds: ["r2"], fileUrls: ["file-of-s2"] },
      ],
    });

    // One survey read for all of them, and the delete bound to exactly the rows read.
    expect(tx.survey.findMany).toHaveBeenCalledTimes(1);
    expect(tx.response.deleteMany).toHaveBeenCalledWith({
      where: { AND: [where, { id: { in: ["r1", "r2", "r3"] } }] },
    });
    expect(tx.display.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["d1", "d3"] } } });
  });

  test("touches nothing when no row matches", async () => {
    const tx = makeTx([]);

    await expect(deleteResponsesInTransaction(tx as never, { id: { in: ["gone"] } })).resolves.toEqual({
      deleted: 0,
      deletedIds: [],
      bySurvey: [],
    });
    expect(tx.response.deleteMany).not.toHaveBeenCalled();
    expect(tx.display.deleteMany).not.toHaveBeenCalled();
  });
});

describe("enqueueDeletedResponseCleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getSurveyUploadElementIds).mockReturnValue({
      fileUpload: new Set(["upload"]),
      signature: new Set(),
    });
    vi.mocked(collectResponseFileUrls).mockReturnValue(["https://files/a.png"]);
    vi.mocked(enqueueResponsesDeletionCleanups).mockResolvedValue({ drainNowIds: ["cln-1"] });
  });

  test("reads the survey and organization from tx when scope is omitted and enqueues cleanup", async () => {
    const tx = {
      survey: {
        findUnique: vi.fn().mockResolvedValue({
          blocks: [],
          questions: [],
          workspaceId: "clwsp",
          workspace: { organizationId: "clorg" },
        }),
      },
    };

    await expect(
      enqueueDeletedResponseCleanup(tx as never, {
        responseId: "r1",
        surveyId: "s1",
        data: { upload: ["https://files/a.png"] },
      })
    ).resolves.toEqual(["cln-1"]);

    expect(tx.survey.findUnique).toHaveBeenCalledWith({
      where: { id: "s1" },
      select: {
        blocks: true,
        questions: true,
        workspaceId: true,
        workspace: { select: { organizationId: true } },
      },
    });
    expect(enqueueResponsesDeletionCleanups).toHaveBeenCalledWith(tx, {
      organizationId: "clorg",
      workspaceId: "clwsp",
      surveys: [{ surveyId: "s1", responseIds: ["r1"], fileUrls: ["https://files/a.png"] }],
    });
  });

  test("uses the provided scope without querying tx.survey again", async () => {
    const tx = { survey: { findUnique: vi.fn() } };

    await expect(
      enqueueDeletedResponseCleanup(tx as never, {
        responseId: "r1",
        surveyId: "s1",
        data: { upload: ["https://files/a.png"] },
        scope: { organizationId: "clorg", workspaceId: "clwsp", survey: { blocks: [], questions: [] } },
      })
    ).resolves.toEqual(["cln-1"]);

    expect(tx.survey.findUnique).not.toHaveBeenCalled();
    expect(enqueueResponsesDeletionCleanups).toHaveBeenCalledWith(tx, {
      organizationId: "clorg",
      workspaceId: "clwsp",
      surveys: [{ surveyId: "s1", responseIds: ["r1"], fileUrls: ["https://files/a.png"] }],
    });
  });

  test("returns an empty list when the survey no longer exists", async () => {
    const tx = { survey: { findUnique: vi.fn().mockResolvedValue(null) } };

    await expect(
      enqueueDeletedResponseCleanup(tx as never, { responseId: "r1", surveyId: "s1", data: {} })
    ).resolves.toEqual([]);

    expect(enqueueResponsesDeletionCleanups).not.toHaveBeenCalled();
  });
});

describe("drainResponseDeletionCleanupsBestEffort", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("drains immediate cleanup rows", async () => {
    vi.mocked(drainDeletionCleanups).mockResolvedValue({ done: 1, again: 0, failed: 0 });

    await drainResponseDeletionCleanupsBestEffort(["cln-1"], { responseId: "r1" });

    expect(drainDeletionCleanups).toHaveBeenCalledWith({ ids: ["cln-1"] });
    expect(logger.error).not.toHaveBeenCalled();
  });

  test("logs and suppresses errors when immediate drain fails", async () => {
    const error = new Error("storage down");
    vi.mocked(drainDeletionCleanups).mockRejectedValue(error);

    await expect(
      drainResponseDeletionCleanupsBestEffort(["cln-1"], { responseId: "r1" })
    ).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith(
      { err: error, responseId: "r1" },
      "Deferred deleted response's file cleanup to the drain job"
    );
  });
});
