import { Controller, Get, NotFoundException, Param, Redirect, Req, Res } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { SkipThrottle } from '@nestjs/throttler'
import type { FastifyReply, FastifyRequest } from 'fastify'

import { MetricsService } from '@/modules/metrics/metrics.service'
import { ClicksService } from '@/modules/urls/clicks.service'
import { DestinationChecksService } from '@/modules/urls/destination-checks.service'
import { isHumanClick } from '@/modules/urls/human-click.util'
import { SHORT_CODE_PATTERN } from '@/modules/urls/short-code.util'
import { LINK_DISABLED, UrlsService } from '@/modules/urls/urls.service'

const LINK_NOT_FOUND = Symbol('link-not-found')

interface RedirectTarget {
  url: string
  statusCode: number
}

@SkipThrottle()
@Controller()
export class RedirectController {
  private readonly statusCode: number
  private readonly appUrl: string
  private readonly disabledUrl: string
  private readonly notFoundUrl: string

  constructor(
    private readonly urls: UrlsService,
    private readonly clicks: ClicksService,
    private readonly destinationChecks: DestinationChecksService,
    private readonly metrics: MetricsService,
    config: ConfigService,
  ) {
    this.statusCode = config.get<number>('shortener.redirectStatus', 302)
    this.appUrl = config.getOrThrow<string>('app.appUrl')
    this.disabledUrl = `${this.appUrl}/link-disabled`
    this.notFoundUrl = `${this.appUrl}/link-not-found`
  }

  @Get()
  @Redirect()
  home(): RedirectTarget {
    return { url: this.appUrl, statusCode: 302 }
  }

  @Get(':shortCode')
  @Redirect()
  async redirect(
    @Param('shortCode') shortCode: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<RedirectTarget> {
    const url = SHORT_CODE_PATTERN.test(shortCode) ? await this.resolve(shortCode) : LINK_NOT_FOUND

    if (url === LINK_NOT_FOUND) {
      this.metrics.increment('http_redirects_not_found_total')
      reply.header('Cache-Control', 'private, max-age=0')
      return { url: this.notFoundUrl, statusCode: 302 }
    }

    if (url === LINK_DISABLED) {
      this.metrics.increment('http_redirects_disabled_total')
      reply.header('Cache-Control', 'private, max-age=0')
      return { url: this.disabledUrl, statusCode: 302 }
    }

    if (isHumanClick(request.method, request.headers)) {
      this.clicks.increment(shortCode)
    } else {
      this.metrics.increment('http_redirects_bot_total')
    }
    this.metrics.increment('http_redirects_total')
    this.destinationChecks.schedule(shortCode)

    // A cached 301 never comes back here: an edited destination wouldn't reach returning visitors
    // and their repeat clicks would go uncounted.
    if (this.statusCode === 302) {
      reply.header('Cache-Control', 'private, max-age=0')
    }

    return { url, statusCode: this.statusCode }
  }

  private async resolve(shortCode: string): Promise<string | typeof LINK_NOT_FOUND> {
    try {
      return await this.urls.resolve(shortCode)
    } catch (error) {
      if (error instanceof NotFoundException) return LINK_NOT_FOUND
      throw error
    }
  }
}
