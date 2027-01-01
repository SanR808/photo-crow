import { join } from 'node:path'

export function mediaToolPath(resources: string, tool: 'ffmpeg' | 'ffprobe', platform = process.platform) {
  return join(resources, 'tools', platform === 'win32' ? tool + '.exe' : tool)
}
