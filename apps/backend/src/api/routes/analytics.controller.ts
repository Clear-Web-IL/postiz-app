import { BadRequestException, Controller, ForbiddenException, Get, Param, Post, Query, Redirect } from '@nestjs/common';
import { Organization, User } from '@prisma/client';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { ApiTags } from '@nestjs/swagger';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';

import { randomBytes } from 'crypto';
import { GetUserFromRequest } from '@gitroom/nestjs-libraries/user/user.from.request';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { EncryptionService } from '@gitroom/nestjs-libraries/services/encryption.service';
import { LINKEDIN_API_VERSION } from '@gitroom/nestjs-libraries/integrations/social/linkedin.provider';
import { memberEntity, memberKey, loadMemberTotals } from '@gitroom/nestjs-libraries/integrations/social/linkedin.member.analytics';

type Workspace = Organization & { users: { role: string; disabled: boolean }[] };
const callback = () => `${process.env.FRONTEND_URL}/api/analytics/linkedin/callback`;

@ApiTags('Analytics')
@Controller('/analytics')
export class AnalyticsController {
  constructor(
    private _integrationService: IntegrationService,
    private _postsService: PostsService,
    private encryption: EncryptionService
  ) {}

  private canAuthorize(org: Workspace) {
    return ['SUPERADMIN', 'ADMIN'].includes(org.users?.[0]?.role) &&
      !org.users[0].disabled && !!process.env.LINKEDIN_PAGE_CLIENT_ID &&
      !!process.env.LINKEDIN_PAGE_CLIENT_SECRET && !!process.env.REDIS_URL;
  }

  @Post('/linkedin/connect/:postId')
  async connectMember(
    @GetOrgFromRequest() org: Workspace,
    @GetUserFromRequest() user: User,
    @Param('postId') postId: string
  ) {
    if (!this.canAuthorize(org)) throw new ForbiddenException();
    const post = await this._postsService.getPostById(postId, org.id);
    if (post?.integration?.providerIdentifier !== 'linkedin' ||
        post.integration.deletedAt || !memberEntity(post.releaseId)) {
      throw new BadRequestException('Select a published personal LinkedIn post.');
    }
    const state = randomBytes(32).toString('hex');
    await ioRedis.set(
      `linkedin:consent:${org.id}:${user.id}:${state}`,
      JSON.stringify({ postId, channel: post.integration.id }), 'EX', 600
    );
    const params = new URLSearchParams({
      response_type: 'code', client_id: process.env.LINKEDIN_PAGE_CLIENT_ID!,
      redirect_uri: callback(), scope: 'r_member_postAnalytics', state,
    });
    return { url: 'https://www.linkedin.com/oauth/v2/authorization?' + params };
  }

  @Get('/linkedin/callback')
  @Redirect()
  async finishMember(
    @GetOrgFromRequest() org: Workspace,
    @GetUserFromRequest() user: User,
    @Query('state') state: string,
    @Query('code') code: string
  ) {
    if (!this.canAuthorize(org) || !/^[a-f0-9]{64}$/.test(state)) throw new ForbiddenException();
    const saved = await ioRedis.getdel(`linkedin:consent:${org.id}:${user.id}:${state}`);
    if (!saved || !code || typeof code !== 'string') {
      throw new BadRequestException('Consent expired or declined. Reopen Statistics to try again.');
    }
    const { postId, channel } = JSON.parse(saved);
    const post = await this._postsService.getPostById(postId, org.id);
    if (!post || post.integration.id !== channel || post.integration.deletedAt ||
        post.integration.providerIdentifier !== 'linkedin') throw new ForbiddenException();
    const result = await fetch('https://www.linkedin.com/oauth/v2/accessToken', {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code', code, redirect_uri: callback(),
        client_id: process.env.LINKEDIN_PAGE_CLIENT_ID!,
        client_secret: process.env.LINKEDIN_PAGE_CLIENT_SECRET!,
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!result.ok) throw new BadRequestException('LinkedIn declined the analytics authorization.');
    const { access_token, expires_in, scope } = await result.json();
    if (!access_token || !Number.isInteger(expires_in) || expires_in <= 60 ||
        (scope && !String(scope).split(/[, ]+/).includes('r_member_postAnalytics'))) {
      throw new BadRequestException('LinkedIn member analytics access was not granted.');
    }
    // IDs differ between apps. Verify access to this channel's published post
    // before saving the new grant. Never replace its publishing credentials.
    const data = await loadMemberTotals(access_token, post.releaseId, 7, LINKEDIN_API_VERSION)
      .catch(() => []);
    if (!data.length) {
      throw new BadRequestException('LinkedIn returned no metrics. Check the post owner and Analytics app permissions, then retry using a recent original post.');
    }
    await ioRedis.set(memberKey(org.id, channel), await this.encryption.encrypt(access_token),
      'EX', expires_in - 60);
    await ioRedis.set(`integration:${org.id}:${post.id}:7`,
      JSON.stringify(this._integrationService.withPeriodTotals(data)), 'EX', 3600);
    return { url: `${process.env.FRONTEND_URL}/launches` };
  }

  @Get('/:integration')
  async getIntegration(
    @GetOrgFromRequest() org: Organization,
    @Param('integration') integration: string,
    @Query('date') date: string
  ) {
    return this._integrationService.checkAnalytics(org, integration, date);
  }

  @Get('/:integration/posts')
  async getIntegrationPosts(
    @GetOrgFromRequest() org: Organization,
    @Param('integration') integration: string,
    @Query('date') date: string
  ) {
    return this._postsService.getChannelPostsAnalytics(
      org.id,
      integration,
      +date
    );
  }

  @Get('/post/:postId')
  async getPostAnalytics(
    @GetOrgFromRequest() org: Workspace,
    @Param('postId') postId: string,
    @Query('date') date: string
  ) {
    const post = await this._postsService.getPostById(postId, org.id);
    const channel = post?.integration;
    if (channel?.providerIdentifier !== 'linkedin' || !post.releaseId ||
        post.releaseId === 'missing' || channel.deletedAt) {
      return this._postsService.checkPostAnalytics(org.id, postId, +date);
    }
    if (!memberEntity(post.releaseId)) return { memberStats: 'unsupported' };
    const key = memberKey(org.id, channel.id);
    if (await ioRedis.exists(key)) {
      const data = await this._postsService.checkPostAnalytics(org.id, postId, +date);
      if (!Array.isArray(data) || data.length) return data;
      if (await ioRedis.exists(key)) return { memberStats: 'unavailable' };
    }
    return { memberStats: this.canAuthorize(org) ? 'connect' : 'admin' };
  }
}
