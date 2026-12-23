import {
  convertAudioTool,
  mergeAudioTool,
  extractAudioTool,
  submitVideoJobTool,
  submitVideoPartsJobTool,
  getJobTool,
  downloadJobResultTool,
  cancelJobTool,
  getQuotaTool,
} from './media.js';

export {
  convertAudioTool,
  mergeAudioTool,
  extractAudioTool,
  submitVideoJobTool,
  submitVideoPartsJobTool,
  getJobTool,
  downloadJobResultTool,
  cancelJobTool,
  getQuotaTool,
};
export const TOOLS = [
  convertAudioTool,
  mergeAudioTool,
  extractAudioTool,
  submitVideoJobTool,
  submitVideoPartsJobTool,
  getJobTool,
  downloadJobResultTool,
  cancelJobTool,
  getQuotaTool,
];
export const TOOL_COUNT = TOOLS.length;
