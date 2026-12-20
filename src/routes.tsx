import { lazy } from "react";
import { Navigate, type RouteObject } from "react-router";

import { useWebGuest } from "@/common/hooks/use-web-guest";
import { isStaticDemo } from "@/common/offline-demo";
import { isWeb } from "@/platform";

import Layout from "./layout";
import DesktopLyrics from "./pages/desktop-lyrics";
import EmptyPage from "./pages/empty";
import MiniPlayer from "./pages/mini-player";
import MusicRecommend from "./pages/music-recommend";
import NotFound from "./pages/not-found";

const DownloadList = lazy(() => import("./pages/download-list"));
const DynamicFeed = lazy(() => import("./pages/dynamic-feed"));
const FollowList = lazy(() => import("./pages/follow-list"));
const Heartbeat = lazy(() => import("./pages/heartbeat"));
const History = lazy(() => import("./pages/history"));
const Later = lazy(() => import("./pages/later"));
const LocalMusicPage = lazy(() => import("./pages/local-music"));
const FeedbackReview = lazy(() => import("./pages/feedback-review"));
const LyricsReview = lazy(() => import("./pages/lyrics-review"));
const LyricsSubmissions = lazy(() => import("./pages/lyrics-submissions"));
const PlayRanking = lazy(() => import("./pages/play-ranking"));
const Search = lazy(() => import("./pages/search"));
const Settings = lazy(() => import("./pages/settings"));
const Share = lazy(() => import("./pages/share"));
const ShareFolder = lazy(() => import("./pages/share/folder"));
const ShareLocal = lazy(() => import("./pages/share/local"));
const UserProfile = lazy(() => import("./pages/user-profile"));
const Folder = lazy(() => import("./pages/video-collection"));
const LocalFavorites = lazy(() => import("./pages/video-collection/local-favorites"));

function WebMember({ children }: { children: React.ReactNode }) {
  return useWebGuest() ? <Navigate to="/" replace /> : children;
}

export const createRoutes = (web = isWeb): RouteObject[] => [
  {
    path: "/",
    element: <Layout />,
    children: [
      {
        index: true,
        element: <MusicRecommend />,
      },
      {
        path: "heartbeat",
        element: web ? (
          <WebMember>
            <Heartbeat />
          </WebMember>
        ) : (
          <Heartbeat />
        ),
      },
      {
        path: "later",
        element: <Later />,
      },
      {
        path: "history",
        element: <History />,
      },
      {
        path: "play-ranking",
        element: <PlayRanking />,
      },
      {
        path: "lyrics-review",
        element: <LyricsReview />,
      },
      {
        path: "feedback-review",
        element: <FeedbackReview />,
      },
      {
        path: "lyrics-submissions",
        element: <LyricsSubmissions />,
      },
      {
        path: "follow",
        element: <FollowList />,
      },
      {
        path: "collection/:id",
        element: <Folder />,
      },
      {
        path: "local-collection/:id",
        element: <LocalFavorites />,
      },
      {
        path: "user/:id",
        element: <UserProfile />,
      },
      {
        path: "settings",
        element: <Settings />,
      },
      {
        path: "download-list",
        element: web ? (
          <WebMember>
            <DownloadList />
          </WebMember>
        ) : (
          <DownloadList />
        ),
      },
      {
        path: "dynamic-feed",
        element: <DynamicFeed />,
      },
      {
        path: "local-music",
        element: web && !isStaticDemo ? <Navigate replace to="/" /> : <LocalMusicPage />,
      },
      {
        path: "share/folder/:id",
        element: <ShareFolder />,
      },
      {
        path: "share/local/:code",
        element: <ShareLocal />,
      },
      {
        path: "share/:bvid",
        element: <Share />,
      },
      {
        path: "search",
        element: <Search />,
      },
      {
        path: "empty",
        element: <EmptyPage />,
      },
    ],
  },
  {
    path: "mini-player",
    element: web && !isStaticDemo ? <Navigate replace to="/" /> : <MiniPlayer />,
  },
  {
    path: "desktop-lyrics",
    element: web && !isStaticDemo ? <Navigate replace to="/" /> : <DesktopLyrics />,
  },
  {
    path: "*",
    element: <NotFound />,
  },
];

const routes = createRoutes();

export default routes;
