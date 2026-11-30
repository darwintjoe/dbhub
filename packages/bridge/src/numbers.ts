import type { Bridge } from "./bridge";
import type { DelegatedBlock, BlockStatus } from "./types";
import { getMeta, setMeta } from "./store";

export class NumbersManager {
  constructor(private bridge: Bridge) {}

  private get store() { return this.bridge.store; }
  private get transport() { return this.bridge.transport; }

  async issue(docType: string, prefix: string, idempotencyKey: string): Promise<number> {
    // CRITICAL gate via status
    const status = await this.bridge.status();
    if (status.dataSafety?.level === "CRITICAL") {
      throw new Error("NUM-009: New document numbers are paused until data safety is reviewed.");
    }

    const existing = await this.store.consumedNumbers.get(idempotencyKey);
    if (existing) return existing.number;

    let block = await this.activeBlock(docType, prefix);
    if (!block) {
      const issued = await this.transport.issueNumberBlock({
        docType,
        prefix,
        size: this.bridge.config.numberBlockSize ?? 20,
      });
      await this.store.numberBlocks.put({
        blockId: issued.blockId,
        docType: issued.docType,
        prefix: issued.prefix,
        rangeFrom: issued.rangeFrom,
        rangeTo: issued.rangeTo,
        nextValue: issued.rangeFrom,
        consumedCount: 0,
        status: "active",
      });
      block = await this.activeBlock(docType, prefix);
    }
    if (!block) throw new Error("NUM-004: No delegated number block available.");

    if (block.consumedCount >= block.rangeTo - block.rangeFrom + 1) {
      // request another block
      const issued = await this.transport.issueNumberBlock({
        docType,
        prefix,
        size: this.bridge.config.numberBlockSize ?? 20,
      });
      await this.store.numberBlocks.put({
        blockId: issued.blockId,
        docType: issued.docType,
        prefix: issued.prefix,
        rangeFrom: issued.rangeFrom,
        rangeTo: issued.rangeTo,
        nextValue: issued.rangeFrom,
        consumedCount: 0,
        status: "active",
      });
      block = await this.activeBlock(docType, prefix);
      if (!block) throw new Error("NUM-004: No delegated number block available.");
    }

    const number = block.rangeFrom + block.consumedCount;
    await this.store.consumedNumbers.put({ idempotencyKey, blockId: block.blockId, number });
    await this.store.numberBlocks.update(block.blockId, { consumedCount: block.consumedCount + 1 });

    await this.bridge.append({
      type: "number.consumed",
      meta: { blockId: block.blockId, idempotencyKey, docType, prefix, number },
      payload: { number },
      captureId: `num:${idempotencyKey}`,
    });

    return number;
  }

  private async activeBlock(docType: string, prefix: string) {
    const blocks = await this.store.numberBlocks.byStatus("active");
    return blocks.find((b) => b.docType === docType && b.prefix === prefix && b.consumedCount < (b.rangeTo - b.rangeFrom + 1)) ?? null;
  }

  async reconcileAll(): Promise<void> {
    const blocks = await this.store.numberBlocks.toArray();
    for (const block of blocks) {
      const consumed = (await this.store.consumedNumbers.byBlockId(block.blockId)).map((c) => c.number);
      try {
        await this.transport.reconcileBlock({ blockId: block.blockId, consumed, voided: [] });
      } catch {
        // ignore offline
      }
    }
  }
}
