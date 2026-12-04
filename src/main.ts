import './styles.css';
import { ReviewApp } from './ui/app';

const app = new ReviewApp();
// 调试/自测钩子：便于端到端脚本读取视图与仓库状态
declare global {
  interface Window {
    __reviewApp: ReviewApp;
  }
}
window.__reviewApp = app;
