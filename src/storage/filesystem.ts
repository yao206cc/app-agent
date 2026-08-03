import fs from 'node:fs';
import path from 'node:path';

/**
 * 文件系统存储层。
 * 负责截图二进制与完整快照 JSON 的文件持久化，
 * 按步骤（step）分目录组织。
 */
export class FileSystemStorage {
  /**
   * 确保目录存在，不存在则递归创建。
   * @param dirPath - 目录路径
   */
  ensureDir(dirPath: string): void {
    fs.mkdirSync(dirPath, { recursive: true });
  }

  /**
   * 获取指定步骤对应的快照目录路径。
   * @param step - 步骤序号
   * @returns 形如 data/snapshots/step_{NNN} 的路径，N 补零到 3 位
   */
  getSnapshotDir(step: number): string {
    return path.join(
      'data',
      'snapshots',
      `step_${String(step).padStart(3, '0')}`,
    );
  }

  /**
   * 保存截图到文件系统，写入 data/snapshots/step_{NNN}/screenshot.png。
   * @param buffer - 截图二进制数据
   * @param step - 步骤序号
   * @returns 截图文件的相对路径
   */
  saveScreenshot(buffer: Buffer, step: number): string {
    const dir = this.getSnapshotDir(step);
    this.ensureDir(dir);
    const filePath = path.join(dir, 'screenshot.png');
    fs.writeFileSync(filePath, buffer);
    return filePath;
  }

  /**
   * 保存完整快照数据为 JSON 文件，写入 data/snapshots/step_{NNN}/snapshot.json。
   * @param data - 快照数据对象
   * @param step - 步骤序号
   * @returns JSON 文件的相对路径
   */
  saveSnapshotData(data: object, step: number): string {
    const dir = this.getSnapshotDir(step);
    this.ensureDir(dir);
    const filePath = path.join(dir, 'snapshot.json');
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
    return filePath;
  }
}
