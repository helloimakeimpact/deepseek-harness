/** Fresh, non-persistent service graph for one browser-owned Agent. */
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { checkSessionLog, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService, type SessionData, type SessionDataCreateOptions } from '@deepseek-ai/dsh-session-data'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'

class EphemeralSessionData extends SessionDataService {
  protected override async createData(header: SessionHeader, options: SessionDataCreateOptions): Promise<SessionData> {
    if (options.parentSource !== undefined) throw new Error('Browser sessions cannot inherit desktop histories')
    return new ArraySessionData(checkSessionLog(header.id, header, options.seed, options.inheritedEventCount, 'snapshot'), this)
  }

  override async open(_id: SessionId): Promise<never> {
    throw new Error('Browser sessions cannot reopen saved data')
  }
}

/** No profile, extension loader, filesystem tools, credentials or persistent histories.
 * @returns One fresh context. Its owner disposes the fiber after the runtime closes.
 */
export async function createOwnedBrowserContext(): Promise<Context> {
  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(EphemeralSessionData)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolsService)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, {})
    return ctx
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
}
