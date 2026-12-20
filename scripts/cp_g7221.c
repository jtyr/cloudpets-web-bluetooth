/*
 * CloudPets <-> G.722.1 (Siren 7, 16 kbps, 16 kHz) converter.
 * Uses libg722_1 (Steve Underwood / spandsp), a reference-grade G.722.1 codec.
 *
 *   cp_g7221 encode in.wav  out.au  [bitrate] [--bitrev]
 *   cp_g7221 decode in.au   out.wav [bitrate] [--bitrev]
 *
 * CloudPets .au = 32-byte header + raw packed G.722.1 frames.
 *   header: 7x uint16 LE  [0x5541, rate, 1600, 1, frames, 0, frames*words_per_frame]
 *           + 18 fixed bytes 0000000000000000000000001000ffffffff
 *   payload: frames * (bits_per_frame/8) bytes, stored as 16-bit words.
 * --bitrev reverses the bits of each payload byte: CloudPets stores the
 * G.722.1 bitstream LSB-first, libg722_1 produces it MSB-first.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include "g722_1/g722_1.h"

static const unsigned char TAIL[18] = {
    0,0,0,0,0,0,0,0,0,0,0,0,0x10,0,0xff,0xff,0xff,0xff
};

static void wr16(FILE *f, uint16_t v){ fputc(v & 0xff, f); fputc(v >> 8, f); }
static void wr32(FILE *f, uint32_t v){ fputc(v&0xff,f); fputc((v>>8)&0xff,f); fputc((v>>16)&0xff,f); fputc((v>>24)&0xff,f); }

/* read entire file */
static unsigned char *slurp(const char *path, long *n){
    FILE *f = fopen(path, "rb");
    if(!f){ perror(path); exit(1); }
    fseek(f,0,SEEK_END); *n = ftell(f); fseek(f,0,SEEK_SET);
    unsigned char *b = malloc(*n);
    if(fread(b,1,*n,f) != (size_t)*n){ perror("read"); exit(1); }
    fclose(f); return b;
}

static unsigned char revbyte(unsigned char b){
    b = (b & 0xF0) >> 4 | (b & 0x0F) << 4;
    b = (b & 0xCC) >> 2 | (b & 0x33) << 2;
    b = (b & 0xAA) >> 1 | (b & 0x55) << 1;
    return b;
}
static void bitrev(unsigned char *p, long n){ for(long i=0;i<n;i++) p[i]=revbyte(p[i]); }

/* Find a WAV 'data' chunk; returns pointer + length, fills *rate,*ch,*bits. */
static unsigned char *wav_data(unsigned char *b, long n, long *dlen, int *rate, int *ch, int *bits){
    if(n<12 || memcmp(b,"RIFF",4) || memcmp(b+8,"WAVE",4)){ fprintf(stderr,"not a WAV\n"); exit(1);}
    long p=12; *rate=0;*ch=0;*bits=0;
    while(p+8<=n){
        char id[5]={0}; memcpy(id,b+p,4);
        uint32_t sz = b[p+4]|(b[p+5]<<8)|(b[p+6]<<16)|((uint32_t)b[p+7]<<24);
        long body=p+8;
        if(!memcmp(id,"fmt ",4)){
            *ch = b[body+2]|(b[body+3]<<8);
            *rate = b[body+4]|(b[body+5]<<8)|(b[body+6]<<16)|((uint32_t)b[body+7]<<24);
            *bits = b[body+14]|(b[body+15]<<8);
        } else if(!memcmp(id,"data",4)){
            *dlen = sz; return b+body;
        }
        p = body + sz + (sz&1);
    }
    fprintf(stderr,"no data chunk\n"); exit(1);
}

int main(int argc, char **argv){
    if(argc<4){ fprintf(stderr,"usage: %s encode|decode in out [bitrate] [--bitrev]\n",argv[0]); return 1; }
    const char *mode=argv[1], *in=argv[2], *out=argv[3];
    int bitrate=16000, brev=0;
    for(int i=4;i<argc;i++){
        if(!strcmp(argv[i],"--bitrev")) brev=1;
        else bitrate=atoi(argv[i]);
    }
    int sample_rate=16000;
    int bytes_per_frame = (bitrate/50)/8;
    int frame_size = (sample_rate==16000)?320:640;

    if(!strcmp(mode,"encode")){
        long n; unsigned char *b=slurp(in,&n);
        long dlen; int rate,ch,bits;
        unsigned char *pcm = wav_data(b,n,&dlen,&rate,&ch,&bits);
        if(rate!=16000||ch!=1||bits!=16){ fprintf(stderr,"need 16kHz mono s16 WAV (got %d Hz %d ch %d bit)\n",rate,ch,bits); return 1;}
        int16_t *amp=(int16_t*)pcm; long nsamp=dlen/2;
        g722_1_encode_state_t st; if(!g722_1_encode_init(&st,bitrate,sample_rate)){fprintf(stderr,"enc init fail\n");return 1;}
        /* pad to whole frames */
        long frames=(nsamp+frame_size-1)/frame_size;
        int16_t *buf=calloc(frames*frame_size,2); memcpy(buf,amp,nsamp*2);
        unsigned char *payload=malloc(frames*bytes_per_frame);
        int got=g722_1_encode(&st,payload,buf,frames*frame_size);
        if(brev) bitrev(payload,got);
        FILE *f=fopen(out,"wb");
        wr16(f,0x5541); wr16(f,sample_rate); wr16(f,1600); wr16(f,1);
        wr16(f,(uint16_t)frames); wr16(f,0); wr16(f,(uint16_t)(frames*(bytes_per_frame/2)));
        fwrite(TAIL,1,18,f);
        fwrite(payload,1,got,f); fclose(f);
        fprintf(stderr,"encoded %ld frames, %d payload bytes, bitrate %d\n",frames,got,bitrate);
    } else if(!strcmp(mode,"decode")){
        long n; unsigned char *b=slurp(in,&n);
        uint16_t rate=b[2]|(b[3]<<8);
        if(rate==16000||rate==32000) sample_rate=rate;
        unsigned char *payload=b+32; long plen=n-32;
        if(brev) bitrev(payload,plen);
        g722_1_decode_state_t st; if(!g722_1_decode_init(&st,bitrate,sample_rate)){fprintf(stderr,"dec init fail\n");return 1;}
        long frames=plen/bytes_per_frame;
        int16_t *pcm=malloc(frames*frame_size*2);
        for(long i=0;i<frames;i++)
            g722_1_decode(&st,pcm+i*frame_size,payload+i*bytes_per_frame,bytes_per_frame);
        long dbytes=frames*frame_size*2;
        FILE *f=fopen(out,"wb");
        fwrite("RIFF",1,4,f); wr32(f,36+dbytes); fwrite("WAVE",1,4,f);
        fwrite("fmt ",1,4,f); wr32(f,16); wr16(f,1); wr16(f,1);
        wr32(f,sample_rate); wr32(f,sample_rate*2); wr16(f,2); wr16(f,16);
        fwrite("data",1,4,f); wr32(f,dbytes); fwrite(pcm,1,dbytes,f); fclose(f);
        fprintf(stderr,"decoded %ld frames -> %ld samples\n",frames,frames*frame_size);
    } else { fprintf(stderr,"unknown mode %s\n",mode); return 1; }
    return 0;
}
