import { posterResponse } from "@/server/videos/poster";

// The poster read (02 §4.2, §6.2): public once the video may be seen by anyone, else the owner or an admin; everyone
// else, a bad id and a video with no poster get the same 404 (posterResponse). `?v=` is accepted and ignored.

export async function GET(
  _request: Request,
  ctx: RouteContext<"/api/media/posters/[videoId]">,
) {
  const { videoId } = await ctx.params;
  return posterResponse(videoId);
}

/**
 * GET's status and headers with no body, from the stored object's details. Its own handler because Next's HEAD runs
 * GET and never reads or cancels the body, and an unread R2 download holds one of the client's connections (P23).
 */
export async function HEAD(
  _request: Request,
  ctx: RouteContext<"/api/media/posters/[videoId]">,
) {
  const { videoId } = await ctx.params;
  return posterResponse(videoId, { head: true });
}
