import type { CreateMomentRequest, MomentAttachmentInput } from "@shiguang/shared/moments";
import type { CreateMomentResult } from "../../durable/repos/moments";
import type { SqliteExecutor } from "../../durable/sqlite";
import { badRequest } from "../../lib/errors";

export type { CreateMomentResult };

export interface MomentCreateRepo {
  createMoment(
    tx: SqliteExecutor,
    input: CreateMomentRequest,
    now: number,
  ): Promise<CreateMomentResult>;
}

export interface MomentServiceDeps {
  repo: MomentCreateRepo;
  now: () => number;
  isValidMediaKey: (key: string) => boolean;
}

export class MomentService {
  constructor(private readonly deps: MomentServiceDeps) {}

  private validateAttachments(attachments?: MomentAttachmentInput[]): void {
    for (const att of attachments ?? []) {
      if (att.kind !== "link" && !this.deps.isValidMediaKey(att.r2_key)) {
        throw badRequest("附件引用不合法");
      }
    }
  }

  /**
   * 写入前校验引用合法性与非空约束，再委托调用方传入的事务执行落库与幂等/墓碑裁决。
   * 锁、冻结门禁、事务开启与提交后广播仍由 UserHub 负责。
   */
  async create(tx: SqliteExecutor, input: CreateMomentRequest): Promise<CreateMomentResult> {
    this.validateAttachments(input.attachments);
    if (!input.content?.trim() && !input.attachments?.length) {
      throw badRequest("内容或附件不能为空");
    }
    return this.deps.repo.createMoment(tx, input, this.deps.now());
  }
}
