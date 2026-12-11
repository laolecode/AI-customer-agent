export const sampleAgent = {
  id: 'after-sales',
  name: '售后客服 Agent',
  version: 'after-sales-v1',
  fallback: '暂时没有找到可以确认的答案。请补充商品和售后问题的具体情况。',
  branches: [
    {
      intentId: 'after-sales-returns',
      label: '退货政策',
      description: '退货条件、退货期限与无理由退货。',
      node: '退货问答',
      seed: {
        id: 'seven-day-return',
        question: '商品支持七天无理由退货吗？',
        variants: ['七天可以退吗？', '收到商品后几天内可以无理由退货？'],
        answer: '符合条件的商品，自签收次日起 7 天内可申请无理由退货。请在订单详情中选择「申请售后」。',
      },
    },
    {
      intentId: 'after-sales-warranty',
      label: '保修政策',
      description: '商品保修、质保期与保修范围。',
      node: '保修问答',
      seed: {
        id: 'warranty',
        question: '保修期有多久？',
        variants: ['保修多长时间？', '商品质保多久？'],
        answer: '样例商品自签收之日起享有 12 个月有限保修。具体范围以商品随附的保修说明为准。',
      },
    },
  ],
};
