export class CommitInfo {
  public hash: string
  public remote: string

  constructor(hash: string, remote: string) {
    this.hash = hash
    this.remote = remote
  }
}
